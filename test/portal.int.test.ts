import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWTVerifyGetKey } from 'jose';
import { Registry } from 'prom-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AppDeps, buildApp } from '../src/app.js';
import { hashId, Oidc } from '../src/auth/oidc.js';
import { createMinecraft, createStubMinecraft } from '../src/minecraft.js';
import { ADMIN, LINUX, OTHER, SITE, STUDENT, World, url } from './helpers.js';

const ISS = 'https://one.example.test', MFA = 'urn:crisper:mfa';
const suite = url ? describe : describe.skip;

suite('for other apps, documentation and the game server', () => {
  const w = new World();
  let app: FastifyInstance;
  let key: CryptoKey, keys: JWTVerifyGetKey;
  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'ES256' }] });
  });
  const make = (over: Partial<AppDeps> = {}) => buildApp({
    pool: w.pool, rentals: w.rentals, registry: new Registry(), publicUrl: 'https://rent.example.test', cookieSecure: false, ledgerMode: 'http', backendModes: {}, adminRequireMfa: true, logger: false, issuer: ISS, dataExport: true,
    oidc: new Oidc(w.pool, { issuer: ISS, clientId: 'c', scopes: 'openid', redirectUri: 'http://x/cb', keys, fetch: (async () => new Response(JSON.stringify({ issuer: ISS, authorization_endpoint: `${ISS}/a`, token_endpoint: `${ISS}/t`, jwks_uri: `${ISS}/j` }))) as unknown as typeof fetch }), ...over,
  });
  beforeEach(async () => { await w.reset(50); await w.pool.query('TRUNCATE listings, people CASCADE'); app = await make(); });
  afterEach(() => app.close());
  afterAll(() => w.close());

  const sec = () => Math.floor(Date.now() / 1000);
  const token = (claims: Record<string, unknown>, aud = 'urn:crisper:api', sub = ADMIN.sub) => new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'k' }).setIssuer(ISS).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(key);
  const admin = (o: Record<string, unknown> = {}) => token({ roles: ['admin'], acr: MFA, auth_time: sec() - 60, ...o });
  const call = async (method: 'GET' | 'PATCH' | 'POST', path: string, t: string | undefined, payload?: object) => app.inject({ method, url: path, headers: t ? { authorization: `Bearer ${t}` } : {}, ...(payload ? { payload } : {}) });

  describe('admin API', () => {
    it('is only for an admin whose second factor is a few minutes old', async () => {
      expect((await call('GET', '/v1/admin/settings', undefined)).statusCode).toBe(401);
      const reads = ['/v1/admin/settings', '/v1/admin/rentals', '/v1/admin/reports', '/v1/admin/controls'], writes = [['PATCH', '/v1/admin/limits'], ['PATCH', '/v1/admin/plans/host-small'], ['PATCH', '/v1/admin/services/hosting'], ['POST', '/v1/admin/rentals/x/stop'], ['POST', '/v1/admin/reports/x'], ['POST', '/v1/admin/controls']] as const;
      for (const [o, code] of [[{ roles: ['moderator'] }, 'forbidden'], [{ roles: ['student'] }, 'forbidden'], [{ acr: undefined }, 'second_factor_required'], [{ auth_time: sec() - 601 }, 'fresh_sign_in_required'], [{ auth_time: undefined }, 'fresh_sign_in_required']] as const) {
        for (const p of reads) { const r = await call('GET', p, await admin(o)); expect([p, r.statusCode]).toEqual([p, code === 'fresh_sign_in_required' ? 200 : 403]); }      // looking needs no fresh code
        for (const [m, p] of writes) { const r = await call(m, p, await admin(o), { places: 1, scope: '*', do: 'pause', reason: 'test' }); expect([p, r.statusCode, r.json().code]).toEqual([p, 403, code]); }
      }
      expect((await call('GET', '/v1/admin/settings', await token({ roles: ['admin'], acr: MFA, auth_time: sec() }, 'urn:crisper:rental'))).statusCode).toBe(401);
      expect((await app.inject({ url: '/v1/admin/settings', headers: { authorization: `Bearer ${await admin()}`, 'x-forwarded-for': '10.9.9.9' } })).statusCode).toBe(404);
    });

    it('finds, stops, unlocks and deletes a rental, with the reason in the log', async () => {
      const r = await w.up(STUDENT, 'host-small', SITE('busy')), list = async (q = '') => (await call('GET', `/v1/admin/rentals${q}`, await admin())).json(), doit = async (what: string, body: object = { reason: 'Mining coins' }) => call('POST', `/v1/admin/rentals/${r.id}/${what}`, await admin(), body);
      expect((await list()).items).toEqual([expect.objectContaining({ id: r.id, backend: 'hosting', owner_sub: STUDENT.sub, locked: false, can: ['stop'], problem: null })]);
      expect((await list('?backend=linux-instances')).items).toEqual([]); expect((await list(`?owner=${OTHER.sub}`)).items).toEqual([]); expect((await list('?problems=1')).items).toEqual([]);
      expect((await doit('stop', { reason: '' })).statusCode).toBe(400); expect((await doit('delete')).statusCode).toBe(409); expect((await doit('explode')).statusCode).toBe(404);
      expect((await doit('stop')).statusCode).toBe(200); await w.rentals.lifecycle?.step?.(r.id);
      const now = (await list()).items[0]; expect(now).toMatchObject({ locked: true }); expect(now.can).toContain('unlock');
      expect((await doit('unlock')).statusCode).toBe(200); expect((await list()).items[0].locked).toBe(false);
      const log = (await w.pool.query(`SELECT actor_sub, action FROM audit_log WHERE rental_id = $1 AND actor_sub = $2`, [r.id, ADMIN.sub])).rows.map((x) => x.action); expect(log).toContain('admin_unlock');
    });

    it('closes an abuse report and pauses a platform', async () => {
      const r = await w.up(STUDENT, 'host-small', SITE('bad')); await w.rentals.admin.report(OTHER, { target: r.id, detail: 'It copies the sign-in page.', category: 'phishing' });
      const open = async (s = 'open') => (await call('GET', `/v1/admin/reports?state=${s}`, await admin())); const [a] = (await open()).json().items;
      expect(a).toMatchObject({ category: 'phishing', rental: { id: r.id } }); expect((await open()).body).not.toContain(OTHER.sub);                                 // who reported stays out
      expect((await call('POST', `/v1/admin/reports/${a.id}`, await admin(), { do: 'burn', note: 'x' })).statusCode).toBe(400);
      expect((await call('POST', `/v1/admin/reports/${a.id}`, await admin(), { do: 'stop', note: 'Right, stopped' })).statusCode).toBe(200);
      expect((await open()).json().items).toEqual([]); expect((await open('resolved')).json().items[0]).toMatchObject({ resolution: 'Right, stopped' });
      const sw = async (b: object) => (await call('POST', '/v1/admin/controls', await admin(), b)); const hosting = (x: { items: { scope: string }[] }) => x.items.find((c) => c.scope === 'hosting');
      expect(hosting((await sw({ scope: 'hosting', do: 'pause', reason: 'Maintenance' })).json())).toMatchObject({ paused: true, reason: 'Maintenance' }); expect((await sw({ scope: 'nothing', do: 'pause', reason: 'abc' })).statusCode).toBe(400);
      expect(hosting((await sw({ scope: 'hosting', do: 'open' })).json())).toMatchObject({ paused: false });
    });

    it('changes prices for new terms, and never what somebody has', async () => {
      const before = (await w.pool.query(`SELECT * FROM plans WHERE slug = 'host-small'`)).rows[0];
      const old = await w.up(STUDENT, 'host-small', SITE('early'));
      try {
        const r = await call('PATCH', '/v1/admin/plans/host-small', await admin(), { units_per_week: 3, tokens_per_week: 3, memory_mib: 300, database_mib: 200, excluded_images: ['kali'] });
        expect(r.json().plans.find((p: { slug: string }) => p.slug === 'host-small')).toMatchObject({ tokens_per_week: 3, memory_mib: 300, database_mib: 200, cpu_millicores: 500, name: 'Small', excluded_images: ['kali'] });
        expect((await w.get(old.id)).price_per_period).toBe(1);
        await w.up(OTHER, 'host-small', SITE('late'));
        expect([await w.balance(STUDENT.sub), await w.balance(OTHER.sub)]).toEqual([49, 47]);
        for (const bad of [{ tokens_per_week: 0 }, { units_per_week: -1 }, { memory_mib: null }, { memory_mib: true }, { active: 'yes' }, { excluded_images: 'kali' }, { price: 1 }]) expect([bad, (await call('PATCH', '/v1/admin/plans/host-small', await admin(), bad)).statusCode]).toEqual([bad, 400]);
        expect((await call('PATCH', '/v1/admin/plans/static-site', await admin(), {})).statusCode).toBe(404);
        const log = (await w.pool.query(`SELECT actor_sub, detail FROM audit_log WHERE action = 'plan_edit' ORDER BY id`)).rows;
        expect(log[0]).toMatchObject({ actor_sub: ADMIN.sub, detail: { slug: 'host-small', before: { tokens: 1 }, after: { tokens: 3 } } });
      } finally {
        await w.pool.query(`UPDATE plans SET units_per_period = 1, display_tokens_per_period = 1, resources = $1, excluded_images = '{}' WHERE slug = 'host-small'`, [before.resources]);
      }
    });

    it('changes places and limits at once', async () => {
      expect((await call('PATCH', '/v1/admin/services/linux-instances', await admin(), { places: 2, paid_only: 3 })).statusCode).toBe(400);
      expect((await call('PATCH', '/v1/admin/services/linux-instances', await admin(), { places: 2, paid_only: 1 })).json().services).toContainEqual({ backend: 'linux-instances', places: 2, paid_only: 1 });
      expect((await call('PATCH', '/v1/admin/services/hosting', await admin(), { places: null })).statusCode).toBe(200);
      expect((await call('PATCH', '/v1/admin/services/nothing', await admin(), {})).statusCode).toBe(404);
      expect((await call('PATCH', '/v1/admin/limits', await admin(), { max_rentals: 1 })).json().limits.max_rentals).toBe(1);
      await w.up(STUDENT, 'host-small', SITE('first'));
      await expect(w.rent(STUDENT, 'host-small', SITE('second'))).rejects.toMatchObject({ code: 'limit_reached' });
      for (const bad of [{ max_rentals: '' }, { other: 1 }, { toString: 1 }]) expect((await call('PATCH', '/v1/admin/limits', await admin(), bad)).statusCode).toBe(400);
      expect((await w.pool.query(`SELECT action FROM audit_log WHERE action IN ('places_edit', 'limits_edit')`)).rowCount).toBe(3);
    });

    it('lets moderators see all listings in the portal and take one down', async () => {
      const r = await w.up(STUDENT, 'host-small', SITE('listed'));
      const v = await w.rentals.listings.save(STUDENT.sub, r, { kind: 'website', title: 'T1', description: 'Some description', category: '', players: '', systems: '', how_to_run: '', source_url: '', external_url: '', server_address: '' }, { poster: Buffer.from('x') });
      const mod = await token({ roles: ['moderator'], acr: MFA }, undefined, OTHER.sub);
      expect((await call('GET', '/v1/moderation/listings', mod)).json().items).toEqual([expect.objectContaining({ id: v, type: 'listing', title: 'T1', address: 'https://listed.apps.example.org' })]);
      expect((await call('POST', `/v1/moderation/listings/${v}`, mod, { decision: 'approve' })).statusCode).toBe(400);
      expect((await call('POST', `/v1/moderation/listings/${v}`, await token({ roles: ['student'], acr: MFA }), { decision: 'take_down', reason: 'Not nice at all' })).statusCode).toBe(403);
      expect((await call('POST', `/v1/moderation/listings/${v}`, mod, { decision: 'take_down', reason: 'Not nice at all' })).json()).toEqual({ id: v, state: 'refused' });
      expect((await call('GET', '/v1/moderation/listings', mod)).json().items).toEqual([]);
    });
  });

  describe('download my data', () => {
    const service = (o: Record<string, unknown> = {}, aud = 'urn:crisper:export') => token({ client_id: 'crisper-one', scope: 'export:read', ...o }, aud, 'crisper-one');
    const get = (sub: string, t?: string, headers = {}) => app.inject({ url: `/internal/v1/export/${sub}`, headers: { ...(t ? { authorization: `Bearer ${t}` } : {}), ...headers } });

    it('answers only Crispr One, inside', async () => {
      expect((await get(STUDENT.sub)).statusCode).toBe(401);
      expect((await get(STUDENT.sub, await service({}, 'urn:crisper:api'))).statusCode).toBe(401);
      expect((await get(STUDENT.sub, await service({ client_id: 'other' }))).statusCode).toBe(403);
      expect((await get(STUDENT.sub, await service({ scope: 'rental:backend' }))).statusCode).toBe(403);
      expect((await get(STUDENT.sub, await admin())).statusCode).toBe(401);
      expect((await get(STUDENT.sub, await service(), { 'x-forwarded-for': '10.9.9.9' })).statusCode).toBe(404);
      await app.close();
      app = await make({ dataExport: false });
      expect((await get(STUDENT.sub, await service())).statusCode).toBe(404);
    });

    it('gives everything of this person, no key, no value, and nothing of others', async () => {
      const f = { ...SITE('my-shop'), env: 'API_KEY=hunter2' };
      const { rental } = await w.rentals.rent(STUDENT, 'host-small', f, randomUUID());
      await w.drain(); w.jump(6); await w.drain();
      await w.up(STUDENT, 'playground-free', LINUX);
      await w.pass(3600);
      await w.up(OTHER, 'host-small', SITE('other-shop'));
      await w.rentals.admin.report(STUDENT, { target: 'https://bad.example.org', category: 'spam', detail: 'It sends spam to everybody.' });
      await w.rentals.listings.person(STUDENT.sub, 'nova', 'Nova Real');
      await w.rentals.listings.person(OTHER.sub, 'otto', 'Otto Other');
      await w.rentals.stop(STUDENT, rental.id);
      for (let i = 0; i < 4; i++) { w.jump(31); await w.drain(); await w.rentals.exports.poll(); }
      const r = await get(STUDENT.sub, await service());
      expect(r.headers['cache-control']).toBe('no-store');
      const j = r.json();
      expect(j).toMatchObject({ app: 'rentals', schema: 1, data: { person: { stage_name: 'nova' }, running_hours: [{ counts_for: 'free' }], reports_sent: [{ target: 'https://bad.example.org' }] }, files: [{ page: 'https://rent.example.test/rentals', bytes: 1024 }] });
      expect(j.data.rentals).toHaveLength(2);
      expect(j.data.rentals.find((x: { kind: string }) => x.kind === 'website')).toMatchObject({ plan: 'Small', variable_names: ['API_KEY'], source: { app: 'my-shop' }, periods: [{ units: 1 }] });
      for (const secret of ['hunter2', 'ssh-ed25519', 'other-shop', 'Otto', OTHER.sub]) expect(r.body).not.toContain(secret);
    });

    it('answers with empty data for somebody we do not know', async () => {
      for (const sub of [randomUUID(), 'not-an-id']) expect((await get(sub, await service())).json()).toMatchObject({ data: {}, files: [] });
    });
  });

  describe('documentation', () => {
    const docs = async () => (await app.inject({ url: '/docs', headers: { accept: 'text/html' } })).body;
    it('takes numbers from the plans and leaves out what is not switched on', async () => {
      const on = await docs();
      expect(on).toMatch(/<td>Free \(websites only\)<\/td><td>¼ CPU, 128 MB memory<\/td><td>1 GB<\/td><td>Free<\/td>/);
      expect(on).toMatch(/<td>Large<\/td><td>2 CPU, 2 GB memory<\/td><td>20 hours, to be used within 7 days<\/td><td>8 tokens \(20 h\)<\/td>/);
      expect(on).toContain('restarted from the backup');
      expect(on).toContain('Download my data');
      expect(on).not.toMatch(/%%|<!--|Minecraft server|Inactivity:|pauses automatically|Attach the game files/);
      await app.close();
      Object.assign(w.rentals.exports, { s3: undefined });
      app = await make({ dataExport: false, siteSleepMinutes: 180, linuxSleepMinutes: 30, minecraft: { api: createStubMinecraft(), address: 'mc.example.test' } });
      const other = await docs();
      expect(other).toContain('without visitors for 3 hours');
      expect(other).toContain('pauses automatically after 30 minutes');
      expect(other).toContain('id="minecraft"');
      expect(other).not.toMatch(/Download my data|restarted from the backup|Download data/);
      expect((await app.inject({ url: '/hosting', headers: { accept: 'text/html' } })).body).toContain('3 hours without visitors');
    });
    it('has a target for every link inside it', async () => {
      const page = await docs();
      for (const [, id] of page.matchAll(/href="(?:\/docs)?#([a-z]+)"/g)) if (id !== 'menu') expect(page).toContain(`id="${id}"`);
    });
  });

  describe('game server', () => {
    const SECRET = 'correct-horse-9';
    const signIn = async (o: { name?: string; authAgo?: number | null } = {}) => {
      const id = randomUUID();
      await w.pool.query(`INSERT INTO sessions (id_hash, sub, email, name, roles, mfa, csrf, expires_at, auth_at) VALUES ($1,$2,'a@example.test',$3,'{student}',false,'t', now() + interval '1 hour', now() - make_interval(secs => $4))`, [hashId(id), STUDENT.sub, o.name ?? 'nova_1', o.authAgo === null ? null : o.authAgo ?? 30]);
      const cookie = `rs_session=${id}`;
      return {
        get: async (p: string) => (await app.inject({ url: p, headers: { cookie, accept: 'text/html' } })).body,
        post: (form: Record<string, string>) => app.inject({ method: 'POST', url: '/games/servers/password', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf: 't', ...form }).toString() }),
      };
    };
    const calls: { url: string; method: string; body?: string }[] = [];
    let answer: (m: string, p: string) => [number, object];
    let lines: string[];
    beforeEach(async () => {
      await app.close();
      calls.length = 0;
      let account = false;
      answer = (m, p) => (p.endsWith('/status') ? [200, { online: 38, max: 50, version: '26.3', tps: 16, mspt: 40, cpu_percent: 74, memory_percent: 64 }] : m === 'GET' ? (account ? [200, { name: 'nova_1', has_password: true }] : [404, { code: 'no_account' }]) : ((account = true), [200, {}]));
      const f = (async (u: string, init: RequestInit) => { const [status, json] = answer(init.method!, u); calls.push({ url: u, method: init.method!, body: init.body as string }); return new Response(JSON.stringify(json), { status }); }) as unknown as typeof fetch;
      lines = [];
      const { Writable } = await import('node:stream');
      app = await make({ minecraft: { api: createMinecraft('http://lobbies.test', async () => 'tok', f), address: 'mc.example.test' }, logger: undefined, logStream: new Writable({ write(c, _e, done) { lines.push(String(c)); done(); } }) });
    });

    it('shows how full and how fast it is to everybody, and the address only with an account', async () => {
      const open = (await app.inject({ url: '/games/servers', headers: { accept: 'text/html' } })).body;
      expect(open).toMatch(/class="l y"[^]*38 of 50[^]*Minor delay[^]*74%[^]*64%/);
      expect(open).not.toContain('mc.example.test');
      expect(open).toContain('/help?category=feature');
      await app.inject('/games/servers');
      expect(calls.length).toBe(1); // one question for all visitors
      expect((await app.inject({ url: '/games', headers: { accept: 'text/html' } })).body).toContain('Hosted Servers');
    });

    it('makes an account with a password after a fresh check, and writes the password nowhere', async () => {
      const s = await signIn();
      const first = await s.get('/games/servers');
      expect(first).toContain('/login?fresh=1&amp;return_to='.replace('&amp;', '&'));
      expect(first).not.toContain('mc.example.test');
      expect(await s.get('/games/servers?account=1')).toContain('name="p1"');
      expect((await s.post({ p1: 'short', p2: 'short' })).body).toContain('8 to 72 characters');
      const no = await s.post({ p1: SECRET, p2: `${SECRET}x` });
      expect([no.statusCode, no.body.includes('do not match'), no.body.includes(SECRET)]).toEqual([400, true, false]);
      expect((await s.post({ p1: SECRET, p2: SECRET })).headers.location).toBe('/games/servers?notice=game_password');
      expect(calls.find((c) => c.method === 'PUT')).toEqual({ url: `http://lobbies.test/v1/minecraft/players/${STUDENT.sub}`, method: 'PUT', body: JSON.stringify({ name: 'nova_1', password: SECRET }) });
      expect(await s.get('/games/servers')).toContain('mc.example.test');
      await s.post({ p1: `${SECRET}2`, p2: `${SECRET}2` });
      expect(calls.filter((c) => c.method === 'PUT').at(-1)!.url).toMatch(/\/password$/);
      const rows = (await w.pool.query(`SELECT detail::text AS t FROM audit_log UNION ALL SELECT data::text FROM outbox UNION ALL SELECT csrf FROM sessions`)).rows.map((r) => r.t).join();
      expect(lines.join('')).toContain('game password set');
      for (const place of [lines.join(''), rows]) expect(place).not.toContain(SECRET);
    });

    it('asks again when the last check is older than 10 minutes, or unknown', async () => {
      for (const authAgo of [601, null]) {
        const s = await signIn({ authAgo });
        expect((await s.post({ p1: SECRET, p2: SECRET })).headers.location).toContain('/login?fresh=1');
        expect(await s.get('/games/servers?account=1')).not.toContain('name="p1"');
      }
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      expect(String((await app.inject('/login?fresh=1')).headers.location)).toContain('max_age=0');
      expect(String((await app.inject('/login')).headers.location)).not.toContain('max_age');
    });

    it('explains a stage name that cannot be a player name, a taken one, a ban and a silent server', async () => {
      expect(await (await signIn({ name: 'Mira Berg' })).get('/games/servers')).toContain('Choose a suitable stage name');
      const s = await signIn();
      const was = answer;
      answer = (m, p) => (m === 'PUT' ? [409, { code: 'name_taken', detail: SECRET }] : was(m, p));
      const taken = await s.post({ p1: SECRET, p2: SECRET });
      expect([taken.statusCode, taken.body.includes('another stage name'), taken.body.includes(SECRET)]).toEqual([409, true, false]);
      answer = (m, p) => (p.includes('/players/') ? [200, { name: 'nova_1', banned: true, ban_reason: 'Griefing <b>', banned_until: null }] : was(m, p));
      const banned = await s.get('/games/servers');
      expect(banned).toContain('Griefing &lt;b&gt;');
      expect(banned).not.toContain('mc.example.test');
      answer = (m, p) => (p.includes('/players/') ? [200, { name: 'old_name', banned: false, has_password: true }] : was(m, p));
      const mismatch = await (await signIn({ name: 'new name!' })).get('/games/servers');
      expect(mismatch).toContain('Your game name is still <b>old_name</b>. Your new name is taken or not possible in the game (3 to 16 letters, digits, _).');
      answer = () => { throw new Error('down'); };
      expect(await s.get('/games/servers?x')).toContain('The game server is not available');
      expect((await s.post({ p1: SECRET, p2: SECRET })).statusCode).toBe(503);
      expect(lines.join('')).not.toContain(SECRET);
    });
  });
});
