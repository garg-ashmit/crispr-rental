/** What other servers of the platform see: the staff app's numbers and two copies of this app side by side. */
import { randomUUID } from 'node:crypto';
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
const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40)) as [string, string, string];

suite('services', () => {
  const w = new World();
  let app: FastifyInstance;
  let key: CryptoKey, keys: JWTVerifyGetKey, foreign: CryptoKey;
  const make = async () => {
    const f = (async () => new Response(JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/a`, token_endpoint: `${ISSUER}/t`, jwks_uri: `${ISSUER}/j` }))) as unknown as typeof fetch;
    return buildApp({
      pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: ISSUER, clientId: 'rental-service', scopes: 'openid', redirectUri: 'http://x/cb', keys, fetch: f }), registry: new Registry(),
      publicUrl: 'https://rent.example.test', cookieSecure: true, ledgerMode: 'http', backendModes: {}, adminRequireMfa: true, logger: false, issuer: ISSUER,
    });
  };
  beforeAll(async () => {
    const pair = await generateKeyPair('ES256');
    key = pair.privateKey;
    foreign = (await generateKeyPair('ES256')).privateKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'ES256' }] });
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
      expect([m.statusCode, m.json()]).toEqual([200, { app: 'rental-service', items: [{ kind: 'listings', label: 'Listings waiting', waiting: 0, oldest_at: null, path: '/moderate' }] }]);
      const a = await ask(await token(['admin'], { acr: MFA }));
      expect(a.json()).toEqual({ app: 'rental-service', items: [{ kind: 'problems', label: 'Rentals with a problem', waiting: 0, oldest_at: null, path: '/admin?problems=1' }, { kind: 'listings', label: 'Listings waiting', waiting: 0, oldest_at: null, path: '/moderate' }] });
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
      expect(await items()).toMatchObject([{ waiting: 1, oldest_at: since }, { kind: 'listings' }]); // a short hiccup is not a problem yet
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

  it('keeps the addresses for servers away from visitors who come through the gate', async () => {
    for (const p of ['/metrics', '/metrics?x', '/v1/moderation/summary']) {
      expect((await app.inject({ url: p, headers: { 'x-forwarded-for': '10.9.9.9' } })).statusCode).toBe(404);
      expect((await app.inject(p)).statusCode).not.toBe(404);
    }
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
    for (const p of ['/hosting', '/games', '/linux']) expect((await app.inject({ url: p, headers: { accept: 'text/html' } })).body).toContain('is not open yet');
  });

  it('makes people with a paying role pay, as the ledger does', () => {
    expect([['teacher'], ['teacher', 'student'], ['student'], []].map((roles) => w.rentals.isExempt({ sub: 'x', roles }))).toEqual([true, false, false, false]);
  });

  it('two copies: a session, a form and a sign-out on one count on the other; background work happens once', async () => {
    const other = await make();
    const c = await cookie(STUDENT);
    const id = randomUUID();
    const rent = { ...SITE('two-copies'), plan: 'host-small', request_id: id };
    const both = await Promise.all([form(c, '/hosting', rent), form(c, '/hosting', rent, other)]);
    expect(both.map((r) => r.headers.location)).toEqual(Array(2).fill(`/rentals?open=${id}&notice=rented#r-${id}`));
    const first = w.rentals;
    w.build();
    const engines = [first, w.rentals];
    const work = () => Promise.all(engines.map(async (e) => { while ((await e.lifecycle.tick()) > 0); await e.metering.pass(); await e.billing.settleDue(); }));
    await work(); w.jump(6); await work();
    expect(await page(c, `/rentals?open=${id}`, other)).toContain('dotc g');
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
