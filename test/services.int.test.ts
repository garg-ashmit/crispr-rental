/** What other servers of the platform see: the staff app's numbers, pushes from Campus Git, and two copies of this app side by side. */
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from 'jose';
import { Registry } from 'prom-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashId, Oidc } from '../src/auth/oidc.js';
import { createOffBackend } from '../src/backends/off.js';
import { BackendError } from '../src/backends/types.js';
import { ADMIN, DAY, HOUR, LINUX, OTHER, SITE, STUDENT, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;
const ISSUER = 'https://one.example.test';
const MFA = 'urn:crisper:mfa';
const SECRET = 'p'.repeat(64);
const GIT = 'https://git.example.test';
const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];

suite('services', () => {
  const w = new World();
  let app: FastifyInstance;
  let key: CryptoKey, keys: JWTVerifyGetKey, foreign: CryptoKey;
  const make = async () => {
    const f = (async () => new Response(JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/a`, token_endpoint: `${ISSUER}/t`, jwks_uri: `${ISSUER}/j` }))) as unknown as typeof fetch;
    return buildApp({
      pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: ISSUER, clientId: 'rental-service', scopes: 'openid', redirectUri: 'http://x/cb', keys, fetch: f }), registry: new Registry(),
      publicUrl: 'https://rent.example.test', cookieSecure: true, ledgerMode: 'http', backendModes: {}, adminRequireMfa: true, logger: false, issuer: ISSUER, pushSecret: SECRET,
      unread: async (_s, token) => (token === 'person-token' ? 120 : undefined),
    });
  };
  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    foreign = (await generateKeyPair('ES256')).privateKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'ES256' }] });
    w.settings.pushFrom = GIT;
  });
  beforeEach(async () => { await w.reset(200); app = await make(); });
  afterEach(() => app.close());
  afterAll(() => w.close());

  const cookie = async (u: { sub: string; roles: string[] }, mfa = false, token: string | null = null) => {
    const id = randomUUID();
    await w.pool.query(`INSERT INTO sessions (id_hash, sub, roles, mfa, csrf, expires_at, access_token, access_expires_at) VALUES ($1,$2,$3,$4,'c1', now() + interval '1 hour', $5, now() + interval '5 minutes')`, [hashId(id), u.sub, u.roles, mfa, token]);
    return `__Host-rs_session=${id}`;
  };
  const form = (c: string, path: string, f: Record<string, string> = {}, to = app) => to.inject({ method: 'POST', url: path, headers: { cookie: c, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf: 'c1', ...f }).toString() });
  const page = async (c: string, path: string, to = app) => (await to.inject({ url: path, headers: { cookie: c, accept: 'text/html' } })).body;

  describe('GET /v1/moderation/summary', () => {
    const token = (roles: string[], o: { acr?: string; aud?: string; iss?: string; exp?: string; by?: CryptoKey; sub?: string } = {}) => new SignJWT({ roles, email: 'x@example.test', ...(o.acr ? { acr: o.acr } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'k' }).setIssuer(o.iss ?? ISSUER).setAudience(o.aud ?? 'urn:crisper:api').setSubject(o.sub ?? ADMIN.sub).setIssuedAt().setExpirationTime(o.exp ?? '10m').sign(o.by ?? key);
    const ask = (t?: string) => app.inject({ url: '/v1/moderation/summary', headers: t ? { authorization: `Bearer ${t}` } : {} });
    const items = async () => (await ask(await token(['admin'], { acr: MFA }))).json().items;

    it('answers 401 without a good token', async () => {
      for (const t of [undefined, 'x', 'a.b.c', await token(['admin'], { acr: MFA, exp: '-1m' }), await token(['admin'], { acr: MFA, aud: 'urn:crisper:ledger' }), await token(['admin'], { acr: MFA, iss: 'https://evil.test' }), await token(['admin'], { acr: MFA, by: foreign })]) {
        expect((await ask(t)).statusCode).toBe(401);
      }
      expect((await app.inject({ url: '/v1/moderation/summary', headers: { cookie: await cookie(ADMIN, true) } })).statusCode).toBe(401); // a browser session is not enough
    });

    it('answers 403 to everyone who is not staff with a second factor', async () => {
      for (const [roles, acr] of [[['student'], undefined], [['student'], MFA], [['teacher'], MFA], [['moderator'], undefined], [['admin'], undefined], [[], MFA]] as const) expect((await ask(await token([...roles], { acr }))).statusCode).toBe(403);
    });

    it('leaves the admins\' item out for moderators, and shows admins a 0', async () => {
      const m = await ask(await token(['moderator'], { acr: MFA }));
      expect([m.statusCode, m.json()]).toEqual([200, { app: 'rental-service', items: [] }]);
      const a = await ask(await token(['admin'], { acr: MFA }));
      expect(a.json()).toEqual({ app: 'rental-service', items: [{ kind: 'problems', label: 'Rentals with a problem', waiting: 0, oldest_at: null, path: '/admin?problems=1' }] });
      expect(a.headers['cache-control']).toBe('no-store');
      expect(a.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('counts each kind of problem, once per rental, and says nothing about anyone', async () => {
      const failed = await w.up(STUDENT, 'web-app-small', SITE('fail-secretname'));
      expect((await w.get(failed.id)).state).toBe('failed');
      const since = (await w.get(failed.id)).stopped_at!.toISOString();
      const down = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '24' });
      vi.spyOn(w.backends['linux-instances'], 'get').mockImplementation(async (id) => ({ rental_id: id, state: 'failed', endpoints: [], message: 'crashed' }));
      await w.pass(300);
      expect(await items()).toMatchObject([{ waiting: 1, oldest_at: since }]); // a short hiccup is not a problem yet
      await w.pass(900);
      expect((await items())[0].waiting).toBe(2);
      const raw = (await ask(await token(['admin'], { acr: MFA }))).body;
      for (const secret of ['secretname', STUDENT.sub, STUDENT.email, failed.id, down.id, 'crashed']) expect(raw).not.toContain(secret);

      const admin = await cookie(ADMIN, true);
      const html = await page(admin, '/admin?problems=1');
      expect(html).toContain('Could not start, or was lost');
      expect(html).toContain('Paid, but not running');
      expect(await page(admin, '/admin')).toContain('2 rentals with a problem');

      vi.restoreAllMocks(); // it recovers by itself
      await w.pass(120);
      expect((await items())[0].waiting).toBe(1);
      await w.rentals.remove(STUDENT, failed.id);
      expect((await items())[0]).toMatchObject({ waiting: 0, oldest_at: null });
    });

    it('sees stops, deletions and charges that are stuck, and an engine that stands still', async () => {
      const kinds = async () => (await w.rentals.admin.problems()).map((p) => p.problem);
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '9' });
      const b = w.backends['linux-instances'];
      vi.spyOn(b, 'suspend').mockRejectedValue(new BackendError(503, 'unavailable', 'down'));
      vi.spyOn(b, 'delete').mockRejectedValue(new BackendError(503, 'unavailable', 'down'));
      await w.rentals.stop(STUDENT, r.id);
      await w.pass(600);
      expect(await kinds()).toEqual([]);
      await w.pass(600);
      expect(await kinds()).toEqual(['not_stopping']);
      vi.mocked(b.suspend).mockRestore();
      await w.pass(120);
      expect(await kinds()).toEqual([]);
      await w.rentals.remove(STUDENT, r.id);
      await w.pass(2 * HOUR);
      expect(await kinds()).toEqual(['not_deleted']);
      vi.restoreAllMocks();
      await w.pass(HOUR);
      expect((await w.get(r.id)).state).toBe('deleted');

      const q = await w.up(OTHER, 'linux-small', { ...LINUX, periods: '9' });
      vi.spyOn(w.ledger, 'settle').mockRejectedValue(new Error('down'));
      await w.rentals.stop(OTHER, q.id);
      await w.pass(2 * HOUR);
      expect(await kinds()).toEqual(['not_charged']);
      vi.restoreAllMocks();
      await w.pass(2 * HOUR);
      expect(await kinds()).toEqual([]);
      await w.up(OTHER, 'linux-small', { ...LINUX, periods: '9' });
      w.jump(HOUR);
      expect(await kinds()).toEqual(['not_handled']);
    });

    it('allows 60 calls a minute per person', async () => {
      const t = await token(['admin'], { acr: MFA });
      for (let i = 0; i < 60; i++) expect((await ask(t)).statusCode).toBe(200);
      expect((await ask(t)).statusCode).toBe(429);
      expect((await ask(await token(['admin'], { acr: MFA, sub: OTHER.sub }))).statusCode).toBe(200);
    });
  });

  describe('push to deploy', () => {
    let n = 0;
    const push = (after: string, o: { ref?: string; repo?: Record<string, unknown>; secret?: string; event?: string; raw?: string } = {}) => {
      const raw = o.raw ?? JSON.stringify({ n: ++n, ref: o.ref ?? 'refs/heads/main', after, repository: { clone_url: `${GIT}/a/site.git`, default_branch: 'main', private: false, ...o.repo } });
      return app.inject({ method: 'POST', url: '/hooks/campus-git', payload: raw, headers: { 'content-type': 'application/json', 'x-forgejo-event': o.event ?? 'push', 'x-forgejo-signature': createHmac('sha256', o.secret ?? SECRET).update(raw).digest('hex') } });
    };
    const up = async (over: Record<string, string> = {}) => {
      const r = await w.up(STUDENT, 'static-site', { ...SITE(`site-${++n}`), periods: '9', ...over });
      await w.rentals.autoDeploy(STUDENT, r.id, true);
      return r;
    };
    const puts = () => vi.spyOn(w.backends.hosting, 'put');

    it('builds exactly the pushed commit, and the member sees it', async () => {
      const c = await cookie(STUDENT);
      const r = await w.up(STUDENT, 'static-site', { ...SITE('push-site'), periods: '9' });
      const put = puts();
      expect((await push(A)).json()).toEqual({ rentals: 0 }); // off until the member switches it on
      expect(await page(c, `/rentals/${r.id}`)).toContain('Deploy on every push: off');
      expect((await form(c, `/rentals/${r.id}/push-on`)).statusCode).toBe(303);
      const res = await push(A);
      expect([res.statusCode, res.json()]).toEqual([202, { rentals: 1 }]);
      expect(await w.rentals.push.pass()).toBe(1);
      expect(put.mock.calls).toEqual([[r.id, expect.objectContaining({ owner_sub: STUDENT.sub, spec: expect.objectContaining({ app: 'push-site', git_ref: A }) })]]);
      expect(await page(c, `/rentals/${r.id}`)).toContain('aaaaaaaa was sent to be built');
      expect((await w.get(r.id)).spec.git_ref).toBeUndefined(); // still follows the branch
      expect(await w.rentals.push.pass()).toBe(0);
      await form(c, `/rentals/${r.id}/push-off`);
      expect((await push(B)).json()).toEqual({ rentals: 0 });
    });

    it('refuses a wrong, missing or misplaced signature', async () => {
      await up();
      expect((await push(A, { secret: 'q'.repeat(64) })).statusCode).toBe(401);
      const raw = JSON.stringify({ ref: 'refs/heads/main', after: A });
      for (const sig of [undefined, '', '00', 'z'.repeat(64), createHmac('sha256', SECRET).update(`${raw} `).digest('hex')]) {
        expect((await app.inject({ method: 'POST', url: '/hooks/campus-git', payload: raw, headers: { 'content-type': 'application/json', 'x-forgejo-event': 'push', ...(sig === undefined ? {} : { 'x-forgejo-signature': sig }) } })).statusCode).toBe(401);
      }
      expect(await w.rentals.push.pass()).toBe(0);
    });

    it('ignores what is not a push to the followed branch of a public repository', async () => {
      await up();
      expect((await push(A, { ref: 'refs/heads/other' })).json()).toEqual({ rentals: 0 });
      expect((await push(A, { repo: { clone_url: `${GIT}/a/site2.git` } })).json()).toEqual({ rentals: 0 });
      for (const o of [{ ref: 'refs/tags/main' }, { repo: { private: true } }, { repo: { private: undefined } }, { event: 'action_run_success' }, { raw: 'nope' }, { raw: 'null' }]) expect((await push(A, o)).json()).toHaveProperty('ignored');
      expect((await push('0'.repeat(40))).json()).toHaveProperty('ignored');
      expect((await push('main; rm -rf /')).json()).toHaveProperty('ignored');
    });

    it('follows the branch the member chose, and knows an address by any spelling', async () => {
      await up({ git_ref: 'live', git_url: `${GIT}/A/Site` });
      expect((await push(A)).json()).toEqual({ rentals: 0 });
      expect((await push(A, { ref: 'refs/heads/live' })).json()).toEqual({ rentals: 1 });
    });

    it('takes a repeated message once: an old push cannot bring an old version back', async () => {
      await up();
      const raw = JSON.stringify({ ref: 'refs/heads/main', after: A, repository: { clone_url: `${GIT}/a/site.git`, default_branch: 'main', private: false } });
      expect((await push('', { raw })).json()).toEqual({ rentals: 1 });
      await push(B);
      expect((await push('', { raw })).json()).toEqual({ ignored: 'repeated' });
      const put = puts();
      await w.rentals.push.pass();
      expect(put.mock.calls.map((x) => (x[1].spec as { git_ref: string }).git_ref)).toEqual([B]); // two pushes at once, one build
    });

    it('waits for a silent platform and for a stopped rental, and says when the platform refuses', async () => {
      const r = await up();
      const put = puts();
      put.mockRejectedValueOnce(new BackendError(503, 'x', 'down'));
      await push(A);
      expect(await w.rentals.push.pass()).toBe(0);
      expect(await w.rentals.push.pass()).toBe(0); // not again at once
      w.jump(61);
      expect(await w.rentals.push.pass()).toBe(1);
      await w.rentals.stop(STUDENT, r.id);
      await push(B);
      expect(await w.rentals.push.pass()).toBe(0);
      await w.rentals.resume(STUDENT, r.id, 1);
      await w.pass(30, 10);
      expect(await w.rentals.push.pass()).toBe(1);
      expect(await w.rentals.push.get(r.id)).toMatchObject({ deployed_commit: B, pending_commit: null });
      put.mockRejectedValueOnce(new BackendError(400, 'x', 'no such commit'));
      await push(C);
      await w.rentals.push.pass();
      expect(await w.rentals.push.get(r.id)).toMatchObject({ deployed_commit: B, pending_commit: null, message: 'cccccccc was not built: no such commit' });
    });

    it('keeps a push that arrives while the one before is being handed over', async () => {
      const r = await up();
      await push(A);
      puts().mockImplementationOnce(async (id) => { await push(B); return { rental_id: id, state: 'running', endpoints: [], message: '' }; });
      await w.rentals.push.pass();
      expect(await w.rentals.push.get(r.id)).toMatchObject({ deployed_commit: A, pending_commit: B });
      await w.rentals.push.pass();
      expect(await w.rentals.push.get(r.id)).toMatchObject({ deployed_commit: B, pending_commit: null });
    });

    it('goes back to the branch with "Deploy again", and forgets pushes when the source changes', async () => {
      const r = await up();
      await push(A); await w.rentals.push.pass();
      const put = puts(), rebuild = vi.spyOn(w.backends.hosting, 'rebuild');
      await w.rentals.rebuild(STUDENT, r.id);
      expect((put.mock.calls[0]![1].spec as { git_ref?: string }).git_ref).toBeUndefined();
      await w.rentals.rebuild(STUDENT, r.id);
      expect([put.mock.calls.length, rebuild.mock.calls.length]).toEqual([1, 1]);
      await push(B);
      await w.rentals.changeSource(STUDENT, r.id, { git_url: 'https://elsewhere.test/a/b' });
      expect(await w.rentals.push.get(r.id)).toMatchObject({ enabled: false, pending_commit: null, deployed_commit: null });
      await expect(w.rentals.autoDeploy(STUDENT, r.id, true)).rejects.toMatchObject({ status: 409 });
      await expect(w.rentals.autoDeploy(OTHER, r.id, false)).rejects.toMatchObject({ status: 404 });
    });

    it('builds at most 20 pushes a day, then the newest one', async () => {
      const r = await up({ periods: '9' });
      const put = puts();
      for (let i = 0; i < 22; i++) { await push(i.toString(16).padStart(40, 'd')); w.jump(60); await w.rentals.push.pass(); }
      expect(put).toHaveBeenCalledTimes(20);
      expect((await w.rentals.push.get(r.id))!.message).toContain('At most 20');
      w.jump(DAY - 21 * 60 + 60);
      await w.rentals.push.pass();
      expect((await w.rentals.push.get(r.id))!.deployed_commit).toBe((21).toString(16).padStart(40, 'd'));
    });

    it('is not there at all without the secret', async () => {
      w.build({ pushFrom: undefined });
      const r = await w.up(STUDENT, 'static-site', { ...SITE('plain'), periods: '9' });
      const plain = await buildApp({ pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: ISSUER, clientId: 'x', scopes: 'openid', redirectUri: 'http://x' }), registry: new Registry(), publicUrl: 'https://x.test', cookieSecure: true, ledgerMode: 'http', backendModes: {}, adminRequireMfa: true, logger: false, issuer: ISSUER });
      expect((await plain.inject({ method: 'POST', url: '/hooks/campus-git', payload: '{}', headers: { 'content-type': 'application/json' } })).statusCode).toBe(404);
      expect(await page(await cookie(STUDENT), `/rentals/${r.id}`, plain)).not.toContain('every push');
      await plain.close();
    });

    it('opens the rental form with the repository filled in', async () => {
      const list = (await app.inject({ url: `/deploy?git_url=${encodeURIComponent(`${GIT}/a/b.git"><script>`)}`, headers: { accept: 'text/html' } })).body;
      expect(list).not.toContain('<script>');
      expect(list).toContain('/plans/static-site?git_url=https%3A%2F%2Fgit.example.test');
      expect(await page(await cookie(STUDENT), `/plans/static-site?git_url=${encodeURIComponent(`${GIT}/a/b.git`)}`)).toContain(`value="${GIT}/a/b.git"`);
    });
  });

  it('keeps the addresses for servers away from visitors who come through the gate', async () => {
    for (const p of ['/metrics', '/metrics?x', '/v1/moderation/summary']) {
      expect((await app.inject({ url: p, headers: { 'x-forwarded-for': '10.9.9.9' } })).statusCode).toBe(404);
      expect((await app.inject(p)).statusCode).not.toBe(404);
    }
    expect((await app.inject({ method: 'POST', url: '/hooks/campus-git', payload: '{}', headers: { 'x-forwarded-for': '10.9.9.9', 'content-type': 'application/json' } })).statusCode).toBe(404);
    expect((await app.inject({ url: '/healthz', headers: { 'x-forwarded-for': '10.9.9.9' } })).statusCode).toBe(200);
  });

  it('looks at a rental at once when its platform reports a change, whatever the message says', async () => {
    const schema = JSON.parse(readFileSync(new URL('./schemas/rental.state_changed.schema.json', import.meta.url), 'utf8')) as { properties: { data: { required: string[] } } };
    expect(schema.properties.data.required).toContain('rental_id');
    const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '9' });
    await w.rentals.lookNow(r.id);
    await w.drain();
    expect((await w.get(r.id)).state).toBe('active'); // a forged "deleted" changes nothing: we ask the platform
    await w.backends['linux-instances'].suspend(r.id);
    await w.rentals.lookNow(r.id);
    await w.drain();
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'platform_stopped' });
  });

  it('shows the bell with a number only when Crispr One answered', async () => {
    const known = await page(await cookie(STUDENT, false, 'person-token'), '/rentals');
    expect(known).toContain(`href="${ISSUER}/inbox" aria-label="Inbox, 120 unread"`);
    expect(known).toContain('<b>99+</b>');
    expect(await page(await cookie(STUDENT, false, 'other'), '/rentals')).toContain('aria-label="Inbox">');
    expect((await app.inject({ url: '/', headers: { accept: 'text/html' } })).body).not.toContain('class="bell"');
  });

  it('hides a platform that is not connected, and keeps what people have there', async () => {
    const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '9' });
    await w.rentals.stop(STUDENT, r.id);
    w.backends['linux-instances'] = createOffBackend('linux-instances');
    w.build();
    app = await make();
    expect((await w.rentals.plans()).some((p) => p.backend === 'linux-instances')).toBe(false);
    await expect(w.rentals.rent(OTHER, 'linux-small', LINUX, randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(w.rentals.resume(STUDENT, r.id, 1)).rejects.toMatchObject({ status: 503 });
    await w.pass(600);
    expect((await w.rentals.metering.status()).find((x) => x.backend === 'linux-instances')?.last_error ?? null).toBeNull();
    expect((await w.get(r.id)).state).toBe('stopped');
    for (const b of ['hosting', 'game-lobbies'] as const) w.backends[b] = createOffBackend(b);
    expect((await app.inject({ url: '/', headers: { accept: 'text/html' } })).body).toContain('Nothing can be rented yet');
  });

  it('makes people with a paying role pay, as the ledger does', () => {
    expect([['teacher'], ['teacher', 'student'], ['student'], []].map((roles) => w.rentals.isExempt({ sub: 'x', roles }))).toEqual([true, false, false, false]);
  });

  it('two copies: a session, a form and a sign-out on one count on the other; background work happens once', async () => {
    const other = await make();
    const c = await cookie(STUDENT);
    const id = randomUUID();
    const rent = { ...SITE('two-copies'), periods: '2', request_id: id };
    const both = await Promise.all([form(c, '/plans/static-site/rent', rent), form(c, '/plans/static-site/rent', rent, other)]);
    expect(both.map((r) => r.headers.location)).toEqual(Array(2).fill(`/rentals/${id}?notice=rented`));
    const first = w.rentals;
    w.build();
    const engines = [first, w.rentals];
    const work = () => Promise.all(engines.map(async (e) => { while ((await e.lifecycle.tick()) > 0); await e.metering.pass(); await e.billing.settleDue(); await e.push.pass(); }));
    await work(); w.jump(6); await work();
    expect(await page(c, `/rentals/${id}`, other)).toContain('st-active');
    await form(c, `/rentals/${id}/stop`, {}, other);
    await work();
    expect(await w.calls(id)).toEqual(['hold:ok:1', 'settle:ok:1']);
    await form(c, '/logout');
    expect((await other.inject({ url: '/rentals', headers: { cookie: c } })).statusCode).toBe(303);
    await other.close();
  });

  it('writes no addresses, codes or user ids of requests into the log', async () => {
    const logged = await buildApp({ pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: ISSUER, clientId: 'x', scopes: 'openid', redirectUri: 'http://x' }), registry: new Registry(), publicUrl: 'https://x.test', cookieSecure: true, ledgerMode: 'http', backendModes: {}, adminRequireMfa: true, issuer: ISSUER });
    const s = (logged.log as unknown as { [k: symbol]: Record<string, (r: unknown) => unknown> });
    const ser = Object.getOwnPropertySymbols(s).concat(Object.getOwnPropertySymbols(Object.getPrototypeOf(s))).map((k) => s[k]).find((v) => v && typeof v === 'object' && typeof v.req === 'function')!;
    expect(ser.req!({ method: 'GET', url: '/auth/callback?code=hunter2', ip: '10.1.2.3' })).toEqual({ method: 'GET', path: '/auth/callback' });
    await logged.close();
  });
});
