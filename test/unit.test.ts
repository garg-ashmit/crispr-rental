import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sessionCookie } from '../src/app.js';
import { createHttpBackend, parseEndpoints, parseImages } from '../src/backends/http.js';
import { BackendError } from '../src/backends/types.js';
import { Poison, withRetries } from '../src/events/consumer.js';
import { createHttpLedger, LedgerError } from '../src/ledger/client.js';
import { HttpProblem } from '../src/problem.js';
import { loadConfig } from '../src/config.js';
import { clientCredentials } from '../src/oauth.js';
import { billable } from '../src/rentals/billing.js';
import { buildSpec, parseEnvLines } from '../src/rentals/spec.js';
import { sshCommand } from '../src/rentals/sshkey.js';
import { presignGet } from '../src/storage/presign.js';
import { KEY, SITE, sshKey } from './helpers.js';
import { esc } from '../src/web/layout.js';

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
function fakeFetch(handler: (c: Call) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit = {}) => {
    const c: Call = { url: String(url), method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body?.toString() };
    calls.push(c);
    const r = handler(c);
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('spec validation (student input)', () => {
  const git = 'https://git.example.test/a/b.git';
  it('accepts a good hosting spec and labels it', () => {
    expect(buildSpec('hosting', { app: 'My-Site', git_url: git, git_ref: 'main' }, {}, 'apps.example.org')).toEqual({ spec: { app: 'my-site', git_url: git, git_ref: 'main', port: 8080 }, label: 'my-site.apps.example.org', claim: 'my-site' });
  });
  it('refuses reserved names, bad names, missing or dangerous git addresses', () => {
    for (const bad of [{ app: 'admin' }, { app: 'a' }, { app: 'a--b' }, { git_url: '' }, { git_url: 'https://x/$(reboot)' }, { git_url: 'https://user:pw@x.test/r' }, { git_url: 'http://x.test/r' }, { git_url: 'https://x.test:8443/r' }, { git_url: 'https://x.test:99999/r' }, { git_url: 'file:///etc/passwd' }, { git_ref: '../x' }, { root_dir: '../x' }, { root_dir: '/etc' }, { root_dir: 'a/.git' }, { git_ref: '--upload-pack=x' }]) {
      expect(() => buildSpec('hosting', { ...SITE('ok-name'), ...bad }), JSON.stringify(bad)).toThrow(HttpProblem);
    }
  });
  it('accepts the same SSH keys as linux-instances', () => {
    const n = (bits: number) => Buffer.concat([Buffer.from([0]), Buffer.alloc(bits / 8, 0xff)]);
    const e = Buffer.from([1, 0, 1]);
    const ok = (key: string) => buildSpec('linux-instances', { image: 'debian-12', ssh_public_key: key }).spec.ssh_public_key;
    expect(ok(`${KEY} me@laptop`)).toBe(KEY);
    expect(ok(sshKey('ssh-rsa', e, n(3072)))).toContain('ssh-rsa');
    expect(ok(sshKey('ecdsa-sha2-nistp256', Buffer.from('nistp256'), Buffer.alloc(65, 4)))).toContain('nistp256');
    expect(() => ok(sshKey('ssh-rsa', e, n(2048)))).toThrow(/3072/);
    expect(() => ok(sshKey('ecdsa-sha2-nistp384', Buffer.from('nistp384'), Buffer.alloc(97, 4)))).toThrow(/Accepted/);
    expect(() => ok(KEY.slice(0, -8))).toThrow(/damaged/);
    expect(() => ok('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toThrow(/PRIVATE/);
    expect(() => ok(`command="x" ${KEY}`)).toThrow(HttpProblem);
    expect(() => buildSpec('linux-instances', { image: 'arch', ssh_public_key: KEY })).toThrow(HttpProblem);
  });
  it('offers only systems the platform has', () => {
    const images = [{ id: 'fedora-43', name: 'Fedora 43', note: '' }];
    expect(buildSpec('linux-instances', { image: 'fedora-43', ssh_public_key: KEY }, { images })).toEqual({ spec: { image: 'fedora-43', ssh_public_key: KEY }, label: 'Fedora 43' });
    expect(() => buildSpec('linux-instances', { image: 'debian-12', ssh_public_key: KEY }, { images })).toThrow(HttpProblem);
    expect(() => buildSpec('linux-instances', { image: '', ssh_public_key: KEY }, { images: [] })).toThrow(HttpProblem);
  });
  it('leaves out systems that do not keep to the contract', () => {
    const good = { id: 'alpine-3.23', name: 'Alpine 3.23', note: 'Very small.' };
    expect(parseImages({ items: [good, good, null, { id: '../x', name: 'x' }, { id: 'Arch', name: 'x' }, { id: 'kali' }, { id: 'kali', name: ' Kali ', note: 7 }, { id: 'long', name: 'n'.repeat(99), note: 'x'.repeat(999) }] }))
      .toEqual([good, { id: 'kali', name: 'Kali', note: '' }, { id: 'long', name: 'n'.repeat(60), note: 'x'.repeat(200) }]);
    expect(() => parseImages({})).toThrow(BackendError);
  });
  it('offers only games the platform has', () => {
    const games = [{ id: 'campus-claim', name: 'Campus Claim' }];
    expect(buildSpec('game-lobbies', { game: 'campus-claim', name: 'Friday night' }, { games }).label).toBe('Campus Claim: Friday night');
    expect(() => buildSpec('game-lobbies', { game: 'minetest', name: 'x1' }, { games })).toThrow(HttpProblem);
  });
  it('reads NAME=value lines and never repeats a value in an error', () => {
    expect(parseEnvLines('A=1\r\n\n# c\nB_2 = "x = y"')).toEqual({ A: '1', B_2: 'x = y' });
    expect(() => parseEnvLines('PORT=1')).toThrow(/platform/);
    try { parseEnvLines('hunter2'); expect.unreachable(); } catch (e) { expect((e as HttpProblem).detail).not.toContain('hunter2'); }
  });
});

describe('ssh command', () => {
  const only = '-i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes';
  it.each([
    ['ssh student@10.1.2.3', KEY, `ssh ${only} student@10.1.2.3`],
    ['ssh -p 2201 student@vm.example.org', KEY, `ssh ${only} -p 2201 student@vm.example.org`],
    ['ssh -J jump@gate.example.org student@10.1.2.3', KEY, `ssh ${only} -o ProxyCommand="ssh ${only} -W %h:%p jump@gate.example.org" student@10.1.2.3`],
    ['ssh -J jump@gate.example.org:2222 student@10.1.2.3', 'ssh-rsa AAAA', `ssh ${only} -o ProxyCommand="ssh ${only} -p 2222 -W %h:%p jump@gate.example.org" student@10.1.2.3`.replaceAll('ed25519', 'rsa')],
    ['ssh -J jump@gate.example.org student@10.1.2.3; reboot', KEY, 'ssh -J jump@gate.example.org student@10.1.2.3; reboot'],
    ['ssh -J a@b,c@d e@f', undefined, 'ssh -J a@b,c@d e@f'],
  ])('%s', (from, key, to) => { expect(sshCommand(from, key)).toBe(to); });
});

describe('session cookie', () => {
  it('cannot be set from a sibling domain over https', () => {
    expect(sessionCookie(true)).toBe('__Host-rs_session');
    expect(sessionCookie(false)).toBe('rs_session'); // browsers refuse the prefix over plain http
  });
});

describe('what a period costs', () => {
  const day = { units: 3, periodSeconds: 86_400 };
  it.each([
    ['a whole day', { ...day, elapsed: 86_400, unbilled: 86_000, whole: true }, 3],
    ['a whole day without a report', { ...day, elapsed: 86_400, unbilled: undefined, whole: true }, 3],
    ['stopped after 7 hours', { ...day, elapsed: 25_200, unbilled: 25_000, whole: false }, 1],
    ['stopped after 9 hours', { ...day, elapsed: 32_400, unbilled: 32_400, whole: false }, 2],
    ['a day in which it ran 10 hours', { ...day, elapsed: 86_400, unbilled: 36_000, whole: true }, 2],
    ['a day in which it never ran', { ...day, elapsed: 86_400, unbilled: 0, whole: true }, 0],
    ['two minutes, too short for a report', { ...day, elapsed: 120, unbilled: 0, whole: false }, 1],
    ['more seconds reported than passed', { units: 1, periodSeconds: 3600, elapsed: 3600, unbilled: 9000, whole: true }, 1],
  ])('%s', (_n, o, quantity) => { expect(billable(o).quantity).toBe(quantity); });
});

describe('download links', () => {
  it('signs like the example in the AWS documentation', () => {
    const u = presignGet({ endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', forcePathStyle: false }, 'examplebucket', 'test.txt', { now: new Date('2013-05-24T00:00:00Z') });
    // The documented example lives 86400 seconds; ours is capped at 900, so only the shape can be compared here.
    expect(u).toMatch(/^https:\/\/examplebucket\.s3\.amazonaws\.com\/test\.txt\?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=[0-9a-f]{64}$/);
  });
});

describe('configuration', () => {
  const env = { DATABASE_URL: 'postgres://x', OIDC_ISSUER: 'http://i/' };
  it('has safe defaults and refuses half a setup', () => {
    expect(loadConfig(env)).toMatchObject({ backendAuth: { audience: 'urn:crisper:rental' }, adminRequireMfa: true, s3: undefined, ledger: { mode: 'stub' } });
    expect(loadConfig({ ...env, APPS_DOMAIN: 'sites.example.org' }).appsDomain).toBe('sites.example.org');
    expect(() => loadConfig({ ...env, APPS_DOMAIN: 'https://x/' })).toThrow(/APPS_DOMAIN/);
    expect(() => loadConfig({ ...env, BACKEND_HOSTING_MODE: 'http' })).toThrow(/BACKEND_HOSTING_URL/);
    expect(() => loadConfig({ ...env, S3_ENDPOINT: 'http://s3' })).toThrow(/S3_ACCESS_KEY/);
    expect(() => loadConfig({ ...env, PORTAL_LINKS: '[["x","javascript:alert(1)"]]' })).toThrow(/PORTAL_LINKS/);
  });
});

describe('outside development', () => {
  const good = {
    DATABASE_URL: 'postgres://x', ENV_NAME: 'prod', PUBLIC_URL: 'https://rent.example.org', OIDC_ISSUER: 'https://one.example.org', IDENTITY_URL: 'http://10.0.0.1:18080', LEDGER_MODE: 'http',
    LEDGER_URL: 'http://10.0.0.1:18081', LEDGER_CLIENT_SECRET: 's', AMQP_URL: 'amqp://u:p@b/', PORTAL_LINKS: '[["Crispr One","https://one.example.org/"]]',
  };
  it('starts without any platform, and offers none of them', () => {
    expect(loadConfig(good)).toMatchObject({ production: true, cookieSecure: true, backends: { hosting: { mode: 'off' }, 'linux-instances': { mode: 'off' }, 'game-lobbies': { mode: 'off' } } });
  });
  it('takes a separate domain for student sites', () => {
    const hosting = { BACKEND_HOSTING_MODE: 'http', BACKEND_HOSTING_URL: 'https://h', BACKEND_CLIENT_SECRET: 's', APPS_DOMAIN: 'sites.example.net' };
    expect(loadConfig({ ...good, ...hosting }).appsDomain).toBe('sites.example.net');
  });
  it.each([
    ['the stub ledger', { LEDGER_MODE: 'stub' }, /LEDGER_MODE/], ['a forgotten ledger mode', { LEDGER_MODE: '' }, /LEDGER_MODE/], ['a stub platform', { BACKEND_GAME_LOBBIES_MODE: 'stub' }, /BACKEND_GAME_LOBBIES_MODE/],
    ['the name dev', { ENV_NAME: 'dev' }, /ENV_NAME/], ['no name at all', { ENV_NAME: '' }, /ENV_NAME/], ['the stand-in login', { OIDC_ISSUER: 'http://oidc.localhost:8181/crisper' }, /OIDC_ISSUER/],
    ['plain http', { PUBLIC_URL: 'http://rent.example.org' }, /PUBLIC_URL/], ['admins without a second factor', { ADMIN_REQUIRE_MFA: 'false' }, /ADMIN_REQUIRE_MFA/],
    ['an insecure cookie', { COOKIE_SECURE: 'false' }, /COOKIE_SECURE/], ['no broker', { AMQP_URL: '' }, /AMQP_URL/], ['an app that makes its own queues', { AMQP_DECLARE: 'true' }, /AMQP_DECLARE/], ['no internal address', { IDENTITY_URL: '' }, /IDENTITY_URL/],
    ['a platform without TLS', { BACKEND_LINUX_INSTANCES_MODE: 'http', BACKEND_LINUX_INSTANCES_URL: 'http://10.0.0.2', BACKEND_CLIENT_SECRET: 's' }, /BACKEND_LINUX_INSTANCES_URL/],
    ['student sites below our own domain', { BACKEND_HOSTING_MODE: 'http', BACKEND_HOSTING_URL: 'https://h', BACKEND_CLIENT_SECRET: 's', APPS_DOMAIN: 'apps.example.org' }, /APPS_DOMAIN/],
    ['student sites on the domain above ours', { BACKEND_HOSTING_MODE: 'http', BACKEND_HOSTING_URL: 'https://h', BACKEND_CLIENT_SECRET: 's', PUBLIC_URL: 'https://rent.club.example.org', APPS_DOMAIN: 'example.org' }, /APPS_DOMAIN/],
    ['no domain for student sites', { BACKEND_HOSTING_MODE: 'http', BACKEND_HOSTING_URL: 'https://h', BACKEND_CLIENT_SECRET: 's' }, /APPS_DOMAIN/],
  ])('refuses %s', (_n, env, message) => { expect(() => loadConfig({ ...good, ...env })).toThrow(message); });
  it('names what is wrong, never a value', () => {
    try { loadConfig({ ...good, LEDGER_MODE: 'stub', AMQP_URL: '', OIDC_ISSUER: 'http://hunter2.test' }); expect.unreachable(); } catch (e) {
      expect((e as Error).message.split('\n')).toHaveLength(4);
      expect((e as Error).message).not.toContain('hunter2');
    }
  });
  it('wants both halves of push to deploy', () => {
    expect(() => loadConfig({ ...good, PUSH_WEBHOOK_SECRET: 'x'.repeat(64) })).toThrow(/CAMPUS_GIT_URL/);
    expect(() => loadConfig({ ...good, PUSH_WEBHOOK_SECRET: 'short', CAMPUS_GIT_URL: 'https://git.example.org' })).toThrow(/32/);
  });
});

describe('events that cannot be handled yet', () => {
  const run = (fail: Error[], stopped = new AbortController(), attempts = 4) => {
    let n = 0;
    return withRetries(async () => { const e = fail[n++]; if (e) throw e; return n; }, { attempts, delayMs: 1, stopped: stopped.signal, onRetry: () => undefined });
  };
  it('are tried again, but not for ever, and never when they are broken', async () => {
    expect(await run([new Error('db'), new Error('db')])).toBe(3);
    await expect(run(Array.from({ length: 9 }, (_, i) => new Error(`db ${i}`)))).rejects.toThrow('db 3');
    await expect(run([new Poison('bad'), new Error('x')])).rejects.toThrow('bad');
  });
  it('are given back at once when the app stops', async () => {
    const stop = new AbortController();
    const waiting = withRetries(async () => { throw new Error('db'); }, { attempts: 9, delayMs: 60_000, stopped: stop.signal, onRetry: () => undefined });
    setTimeout(() => stop.abort(), 10);
    await expect(waiting).rejects.toThrow('db');
  });
});


describe('http ledger client', () => {
  it('shows what can be spent, not what is already reserved', async () => {
    const { f } = fakeFetch((c) => ({ status: 200, body: c.url.endsWith('/token') ? { access_token: 't' } : { exempt: false, balance: 9, held: 4, available: 5 } }));
    expect(await createHttpLedger({ baseUrl: 'http://l', tokenUrl: 'http://i/token', clientId: 'c', clientSecret: 's', fetch: f }).summary('u')).toEqual({ exempt: false, balance: 5 });
  });

  const opts = { baseUrl: 'http://ledger', tokenUrl: 'http://idp/token', clientId: 'rental-service', clientSecret: 's' };

  it('sends reason, quantity and idempotency key, never an amount; asks for the scopes explicitly', async () => {
    const { f, calls } = fakeFetch((c) => c.url.endsWith('/token') ? { status: 200, body: { access_token: 't1', expires_in: 600 } }
      : { status: 201, body: { txn_id: 'x', amount: 3, balance_after: 7, replayed: false } });
    const l = createHttpLedger({ ...opts, fetch: f });
    expect(await l.spend({ userId: 'u', reason: 'instance_rental', quantity: 3, reference: 'rental:1', idempotencyKey: 'k1' })).toEqual({ amount: 3, balanceAfter: 7 });
    expect(calls[0]!.body).toContain('scope=ledger%3Ahold+ledger%3Aspend+ledger%3Aread');
    const body = JSON.parse(calls[1]!.body!);
    expect(body).toEqual({ user_id: 'u', reason: 'instance_rental', quantity: 3, reference: 'rental:1', idempotency_key: 'k1' });
    expect(body.amount).toBeUndefined();
    expect(calls[1]!.headers.authorization).toBe('Bearer t1');
  });

  it('treats 409 exempt_role as terminal and does not retry', async () => {
    const { f, calls } = fakeFetch((c) => c.url.endsWith('/token') ? { status: 200, body: { access_token: 't' } }
      : { status: 409, body: { code: 'exempt_role', title: 'outside the token system' } });
    const l = createHttpLedger({ ...opts, fetch: f });
    const err = await l.spend({ userId: 'u', reason: 'lobby_rental', quantity: 1, reference: 'r', idempotencyKey: 'k' }).catch((e) => e);
    expect(err).toBeInstanceOf(LedgerError);
    expect(err.code).toBe('exempt_role');
    expect(err.terminal).toBe(true);
    expect(calls.filter((c) => !c.url.endsWith('/token'))).toHaveLength(1);
  });

  it('fetches a fresh token once after a 401', async () => {
    let n = 0;
    const { f, calls } = fakeFetch((c) => c.url.endsWith('/token') ? { status: 200, body: { access_token: `t${++n}` } }
      : c.headers.authorization === 'Bearer t1' ? { status: 401, body: { code: 'invalid_token' } } : { status: 200, body: { exempt: false, balance: 5 } });
    const l = createHttpLedger({ ...opts, fetch: f });
    expect(await l.summary('u')).toEqual({ exempt: false, balance: 5 });
    expect(calls.map((c) => c.headers.authorization).filter(Boolean)).toEqual(['Basic cmVudGFsLXNlcnZpY2U6cw==', 'Bearer t1', 'Basic cmVudGFsLXNlcnZpY2U6cw==', 'Bearer t2']);
  });

  it('marks 5xx as retriable', async () => {
    const { f } = fakeFetch((c) => c.url.endsWith('/token') ? { status: 200, body: { access_token: 't' } } : { status: 503, body: {} });
    const err = await createHttpLedger({ ...opts, fetch: f }).summary('u').catch((e) => e);
    expect(err.terminal).toBe(false);
  });
});

describe('http backend driver', () => {
  const driver = (body: unknown, status = 200) => {
    const { f, calls } = fakeFetch(() => ({ status, body }));
    return { b: createHttpBackend('hosting', 'http://hosting:8080/', async () => 'tok', f), calls };
  };
  const plan = { cpu_millicores: 1, memory_mib: 1, storage_gib: 1, max_processes: 1, egress_mbps: 1 };

  it('sends owner_sub, plan and spec with a bearer token', async () => {
    const { b, calls } = driver({ rental_id: 'r1', state: 'pending', endpoints: [], message: 'ok' }, 202);
    expect((await b.put('r1', { owner_sub: 'u', plan, spec: { app: 'x' } })).state).toBe('pending');
    expect(calls[0]).toMatchObject({ url: 'http://hosting:8080/v1/rentals/r1', method: 'PUT' });
    expect(calls[0]!.headers.authorization).toBe('Bearer tok');
    await b.suspend('r1');
    expect(calls[1]).toMatchObject({ url: 'http://hosting:8080/v1/rentals/r1/suspend', method: 'POST' });
    await b.patchEnv('r1', { set: { A: '1' }, unset: ['B'] });
    expect(calls[2]).toMatchObject({ url: 'http://hosting:8080/v1/rentals/r1/env', method: 'PATCH', body: '{"set":{"A":"1"},"unset":["B"]}' });
  });

  it('reads the endpoint list, and drops what is not safe to show', () => {
    expect(parseEndpoints([
      { kind: 'ssh', host: 'h.test', port: 22, user: 'student', command: 'ssh h' }, { kind: 'https', url: 'https://a.test' }, { kind: 'udp', host: 'h', port: 5 },
      { kind: 'https', url: 'javascript:alert(1)' }, { kind: 'ssh', host: 'h; rm -rf /', port: 22 }, { kind: 'tcp', host: 'h', port: 99_999 }, null,
    ])).toEqual([{ kind: 'ssh', host: 'h.test', port: 22, user: 'student', command: 'ssh h' }, { kind: 'https', url: 'https://a.test/' }, { kind: 'udp', host: 'h', port: 5 }]);
    expect(parseEndpoints({ url: 'https://games.test/l/ABC', lobby_code: 'ABC' })).toEqual([{ kind: 'https', url: 'https://games.test/l/ABC' }]);
    expect(parseEndpoints({})).toEqual([]);
  });

  it('needs the usage cursor', async () => {
    const good = driver({ until: '2026-11-26T10:00:00.000Z', items: [{ rental_id: 'r', seconds_running: 12.4, cpu_seconds: -1 }] });
    expect(await good.b.usage(new Date('2026-11-26T09:00:00Z'))).toMatchObject({ until: new Date('2026-11-26T10:00:00Z'), items: [{ rental_id: 'r', seconds_running: 12, cpu_seconds: 0 }] });
    expect(good.calls[0]!.url).toContain('since=2026-11-26T09%3A00%3A00.000Z');
    await expect(driver({ items: [] }).b.usage(new Date())).rejects.toMatchObject({ code: 'no_cursor' });
  });

  it('tells a refusal from a problem that will pass', async () => {
    const err = async (status: number, body: unknown = {}) => driver(body, status).b.get('r').catch((e: BackendError) => e) as Promise<BackendError>;
    expect(await err(400, { code: 'invalid_request', title: 'spec.app is a reserved name' })).toMatchObject({ terminal: true, message: 'spec.app is a reserved name' });
    for (const s of [404, 409, 422, 501]) expect((await err(s)).terminal).toBe(true);
    for (const s of [401, 403, 429, 500, 502, 503]) expect((await err(s)).terminal).toBe(false);
    expect((await driver('x').b.get('r').catch((e: BackendError) => e) as BackendError).status).toBe(502);
  });

  it('asks for a token for the backends only', async () => {
    const { f, calls } = fakeFetch(() => ({ status: 200, body: { access_token: 't', expires_in: 600 } }));
    const t = clientCredentials({ tokenUrl: async () => 'http://i/token', clientId: 'c', clientSecret: 's', scope: 'rental:backend', resource: 'urn:crisper:rental', fetch: f, onError: () => new Error('x') });
    expect([await t(), await t()]).toEqual(['t', 't']);
    expect(calls.length).toBe(1);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toMatchObject({ scope: 'rental:backend', resource: 'urn:crisper:rental' });
  });
});

describe('html escaping', () => {
  it('escapes everything that could break out', () => {
    expect(esc(`<script>"x"&'y'</script>`)).toBe('&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
  });
});

describe('settings', () => {
  it('that the code reads are all handed over by the compose file', () => {
    const compose = readFileSync(new URL('../deploy/docker-compose.yml', import.meta.url), 'utf8');
    const read = new Set([...readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8').matchAll(/env\.([A-Z][A-Z0-9_]+)|req\(env, '([A-Z0-9_]+)'\)/g)].map((m) => m[1] ?? m[2]!));
    // Fixed in the image or only for a developer's machine.
    const own = new Set(['PORT', 'LISTEN_HOST', 'COOKIE_SECURE', 'LEDGER_STUB_START_BALANCE', 'STUB_PROVISION_SECONDS', 'LIFECYCLE_INTERVAL_MS', 'METERING_INTERVAL_MS',
      // Part of the contract, or nobody needed another value yet: the built-in one counts.
      'OIDC_SCOPES', 'OIDC_AUDIENCE', 'LEDGER_CLIENT_ID', 'BACKEND_CLIENT_ID', 'BACKEND_AUDIENCE', 'EXPIRING_FRACTION', 'MAX_RENTALS_CREATED_PER_HOUR', 'MAX_ABUSE_REPORTS_PER_HOUR', 'PROVISION_TIMEOUT_SECONDS',
      'FAILED_KEEP_DAYS', 'AUTO_EXPORT_BEFORE_DELETE', 'USAGE_KEEP_DAYS', 'S3_FORCE_PATH_STYLE', 'AMQP_QUEUE', 'AMQP_EXCHANGE', 'AMQP_DLX', 'OUTBOX_RETENTION_DAYS']);
    expect([...read].filter((n) => !own.has(n) && !new RegExp(`^\\s+${n}:`, 'm').test(compose))).toEqual([]);
  });

  it('allow student sites on a domain of their own, or on exactly "students." below ours', () => {
    const base = {
      ENV_NAME: 'prod', PUBLIC_URL: 'https://rent.our.example', DATABASE_URL: 'x', OIDC_ISSUER: 'https://one.our.example', OIDC_CLIENT_ID: 'a', IDENTITY_URL: 'http://id', LEDGER_MODE: 'http', LEDGER_URL: 'http://l', LEDGER_CLIENT_SECRET: 's',
      AMQP_URL: 'amqp://x', PORTAL_LINKS: '[["Crispr One","https://one.our.example/"]]', BACKEND_HOSTING_MODE: 'http', BACKEND_HOSTING_URL: 'https://h', BACKEND_CLIENT_SECRET: 's',
    };
    const refused = (d: string) => { try { loadConfig({ ...base, APPS_DOMAIN: d }); return false; } catch (e) { return (e as Error).message.includes('APPS_DOMAIN'); } };
    expect(['sites.example', 'student.sites.test', 'students.our.example'].map(refused)).toEqual([false, false, false]);
    expect(['our.example', 'student.our.example', 'x.students.our.example', 'rent.our.example', 'example'].map(refused)).toEqual([true, true, true, true, true]);
  });
});
