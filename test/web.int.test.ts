import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Registry } from 'prom-client';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashId, Oidc } from '../src/auth/oidc.js';
import { BackendError } from '../src/backends/types.js';
import { ADMIN, LINUX, OTHER, SITE, STUDENT, TEACHER, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;

suite('web', () => {
  const w = new World();
  let app: FastifyInstance;
  beforeEach(async () => {
    await w.reset();
    const registry = new Registry();
    app = await buildApp({
      pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: 'http://oidc.test', clientId: 'rental-service', scopes: 'openid', redirectUri: 'http://x/cb' }),
      registry, publicUrl: 'http://localhost:18400', cookieSecure: false, ledgerMode: 'stub', backendModes: { hosting: 'stub' }, adminRequireMfa: true, logger: false,
      issuer: 'http://oidc.test/crisper', links: [['Crispr One', 'http://one.test/'], ['Rentals', 'http://rent.test/']],
    });
  });
  afterEach(() => app.close());
  afterAll(() => w.close());

  const signIn = async (u: { sub: string; email: string; roles: string[] }, mfa = false) => {
    const id = randomUUID();
    await w.pool.query(`INSERT INTO sessions (id_hash, sub, email, roles, mfa, csrf, expires_at) VALUES ($1,$2,$3,$4,$5,'csrf-1', now() + interval '1 hour')`, [hashId(id), u.sub, u.email, u.roles, mfa]);
    return {
      get: (path: string) => app.inject({ url: path, headers: { cookie: `rs_session=${id}`, accept: 'text/html' } }),
      post: (path: string, form: Record<string, string> | [string, string][] = {}, csrf = 'csrf-1') => app.inject({
        method: 'POST', url: path, headers: { cookie: `rs_session=${id}`, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams([...(Array.isArray(form) ? form : Object.entries(form)), ['csrf', csrf]]).toString(),
      }),
    };
  };

  it('serves health, metrics and the catalogue, without any script', async () => {
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/readyz')).statusCode).toBe(200);
    expect((await app.inject('/metrics')).body).toContain('rentals{state="active"}');
    const home = await app.inject({ url: '/', headers: { accept: 'text/html' } });
    expect(home.body).toContain('Small Linux instance');
    expect(home.body).toContain('http://one.test/tokens');
    expect(home.headers['content-security-policy']).toContain("default-src 'none'");
    expect(home.headers['content-security-policy']).toContain("form-action 'self' http://oidc.test;");
    expect(home.body).not.toMatch(/<script|onsubmit|javascript:/i);
    for (const slug of ['static-site', 'linux-small', 'game-lobby']) expect((await app.inject(`/plans/${slug}`)).statusCode).toBe(200);
  });

  it('rents, shows, extends, exports, stops and deletes through forms', async () => {
    const s = await signIn(STUDENT);
    const id = randomUUID();
    const form = { ...SITE('my-site'), periods: '2', request_id: id };
    expect((await s.post('/plans/static-site/rent', form, 'wrong')).statusCode).toBe(403);
    expect((await s.post('/plans/static-site/rent', { ...form, git_url: '' })).body).toContain('Git repository address is required');
    expect((await s.post('/plans/static-site/rent', form)).headers.location).toBe(`/rentals/${id}?notice=rented`);
    await w.drain(); w.jump(6); await w.drain();

    const page = await s.get(`/rentals/${id}`);
    expect(page.body).toContain('https://my-site.apps.example.org');
    expect(page.body).toContain('Environment variables (0)');
    expect((await s.get('/rentals')).body).toContain('will still cost about <b>1 token</b>');
    expect((await s.get(`/rentals/${id}/logs`)).body).toContain('simulated log');
    const builds = await s.get(`/rentals/${id}/builds`);
    expect((await s.get(/\/rentals\/[^"]+\/builds\/[^"]+/.exec(builds.body)![0])).body).toContain('simulated build log');

    await s.post(`/rentals/${id}/env`, { env: 'A=1\nB=2' });
    await s.post(`/rentals/${id}/env`, [['unset', 'A'], ['unset', 'B'], ['env', 'C=3']]);
    expect((await w.get(id)).env_names).toEqual(['C']);
    expect((await s.post(`/rentals/${id}/restart`)).headers.location).toContain('restarted');
    expect((await s.post(`/rentals/${id}/rebuild`)).headers.location).toContain('notice=rebuild');
    await s.post(`/rentals/${id}/source`, { root_dir: 'apps/web', git_url: 'https://git.example.test/a/site.git', git_ref: 'v2' });
    expect((await w.get(id)).spec).toMatchObject({ root_dir: 'apps/web', git_ref: 'v2', app: 'my-site' });
    expect((await s.post(`/rentals/${id}/extend`, { periods: '3', request_id: randomUUID() })).statusCode).toBe(303);
    await s.post(`/rentals/${id}/export`);
    await w.rentals.exports.poll();
    const link = /\/rentals\/[^"]+\/exports\/[^"]+/.exec((await s.get(`/rentals/${id}`)).body)![0];
    expect((await s.get(link)).headers.location).toContain('X-Amz-Signature=');

    await s.post(`/rentals/${id}/stop`);
    expect((await s.get(`/rentals/${id}`)).body).toContain('You stopped it');
    expect((await s.post(`/rentals/${id}/delete`)).statusCode).toBe(400);
    await s.post(`/rentals/${id}/delete`, { sure: 'yes' });
    expect((await w.get(id)).state).toBe('deleted');
  });

  it('restarts a Linux machine, and only a running one', async () => {
    const r = await w.up(STUDENT, 'linux-small', LINUX);
    let n = 0;
    w.backends['linux-instances'].restart = async () => { n++; };
    const s = await signIn(STUDENT);
    expect((await s.get(`/rentals/${r.id}`)).body).toContain(`action="/rentals/${r.id}/restart"`);
    expect((await s.post(`/rentals/${r.id}/restart`)).headers.location).toContain('notice=restarted');
    await s.post(`/rentals/${r.id}/stop`);
    expect((await s.get(`/rentals/${r.id}`)).body).not.toContain('/restart"');
    expect((await s.post(`/rentals/${r.id}/restart`)).statusCode).toBe(409);
    expect(n).toBe(1);
  });

  it('shows the systems of the platform, and serves the last list or two old ones while it cannot say', async () => {
    const s = await signIn(STUDENT);
    const page = async () => (await s.get('/plans/linux-small')).body;
    const forget = () => Object.assign(w.rentals, { lists: new Map() });
    const later = () => { for (const l of (w.rentals as unknown as { lists: Map<string, { until: number }> }).lists.values()) l.until = 0; };
    const linux = w.backends['linux-instances'];
    let asked = 0;
    linux.images = async () => { asked++; return [{ id: 'kali', name: 'Kali <b>', note: 'Only for your own machines & targets.' }]; };
    expect(await page()).toContain('value="kali" checked><span><b>Kali &lt;b&gt;</b>');
    expect(await page()).toContain('Only for your own machines &amp; targets.');
    expect(asked).toBe(1);
    expect((await s.post('/plans/linux-small/rent', { ...LINUX, periods: '1', request_id: randomUUID() })).body).toContain('Pick a system: Kali');
    const id = randomUUID();
    await s.post('/plans/linux-small/rent', { ...LINUX, image: 'kali', periods: '1', request_id: id });
    expect(await w.get(id)).toMatchObject({ label: 'Kali <b>', spec: { image: 'kali' } });
    linux.images = async () => { asked++; throw new BackendError(503, 'unavailable', 'down'); };
    later();
    expect(await page()).toContain('value="kali"');
    await page();
    expect(asked).toBe(2); // a silent platform is not asked for every page
    forget();
    expect(await page()).toMatch(/value="ubuntu-24.04" checked[^]*value="debian-12"/);
    linux.images = async () => { throw new BackendError(404, 'not_found', 'Not found'); };
    forget();
    expect(await page()).toContain('value="debian-12"');
    linux.images = async () => [];
    forget();
    expect(await page()).toContain('No system can be chosen at the moment');
    expect((await app.inject('/plans/linux-small')).body).not.toContain('Ubuntu or Debian');
  });

  it('tells about sleeping sites and closed ports before and after renting', async () => {
    const s = await signIn(STUDENT);
    const form = (await s.get('/plans/static-site')).body;
    expect(form).toContain('goes to sleep');
    expect(form).toContain('choose a plan with a database');
    const r = await w.up(STUDENT, 'static-site', SITE('sleepy'));
    expect((await s.get(`/rentals/${r.id}`)).body).toContain('goes to sleep');
    const l = await w.up(STUDENT, 'linux-small', LINUX);
    expect((await s.get(`/rentals/${l.id}`)).body).toContain('ssh -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes -p ');
  });

  it('shows the address of a site as a link only when somebody answers there', async () => {
    const s = await signIn(STUDENT);
    const r = await w.rent(STUDENT, 'static-site', SITE('early'));
    const both = async () => [(await s.get(`/rentals/${r.id}`)).body, (await s.get('/rentals')).body];
    const closed = async () => {
      for (const b of await both()) {
        expect(b).toContain('https://early.apps.example.org<div class="small muted">opens when it is ready</div>');
        expect(b).not.toContain('href="https://early.apps.example.org');
        expect(b).toContain('http-equiv="refresh"');
      }
    };
    const open = async () => { for (const b of await both()) { expect(b).toContain('href="https://early.apps.example.org'); expect(b).not.toContain('opens when it is ready'); } };
    await closed();
    await w.drain();
    expect((await w.get(r.id)).state).toBe('provisioning');
    await closed();
    w.jump(6); await w.drain();
    await open();
    await w.pool.query(`UPDATE rentals SET backend_state = 'pending' WHERE id = $1`, [r.id]); // it starts again while it is paid for
    await closed();
    await w.pool.query(`UPDATE rentals SET backend_state = 'running' WHERE id = $1`, [r.id]);
    await open();
    await w.rentals.stop(STUDENT, r.id);
    for (const b of await both()) { expect(b).not.toContain('opens when it is ready'); expect(b).not.toContain('href="https://early.apps.example.org'); }
  });

  it('speaks of exports only when they are on', async () => {
    const r = await w.up(STUDENT, 'linux-small', LINUX);
    const s = await signIn(STUDENT);
    const pages = async () => (await Promise.all(['/', '/plans/linux-small', '/plans/static-site', '/rentals', `/rentals/${r.id}`].map((p) => s.get(p)))).map((x) => x.body).join('');
    expect(await pages()).toContain('Request an export');
    Object.assign(w.rentals.exports, { s3: undefined });
    const off = await pages();
    expect(off).not.toMatch(/export/i);
    expect(off).toContain('in git or on your own computer');
    expect((await s.post(`/rentals/${r.id}/export`)).statusCode).toBe(404);
  });

  it('shows a rental and its tools only to the member who rents it', async () => {
    const r = await w.up(STUDENT, 'web-app-small', SITE('private-app'));
    const o = await signIn(OTHER);
    for (const path of ['', '/logs', '/builds', `/builds/${r.id}`]) expect((await o.get(`/rentals/${r.id}${path}`)).statusCode).toBe(404);
    for (const a of ['stop', 'resume', 'extend', 'restart', 'env', 'rebuild', 'source', 'export', 'delete']) {
      const res = await o.post(`/rentals/${r.id}/${a}`, { sure: 'yes', env: 'A=1', request_id: randomUUID(), periods: '1', git_url: 'https://git.example.test/x/y.git' });
      expect([a, res.statusCode]).toEqual([a, 404]);
    }
    expect((await w.get(r.id)).state).toBe('active');
    const admin = await signIn(ADMIN, true);
    expect((await admin.get(`/rentals/${r.id}`)).statusCode).toBe(200);
    expect((await admin.get(`/rentals/${r.id}/logs`)).statusCode).toBe(404); // logs may hold private data
    expect((await (await signIn(ADMIN, false)).get(`/rentals/${r.id}`)).statusCode).toBe(404);
    expect((await app.inject('/v1/rentals')).headers['content-type']).toContain('application/problem+json');
    const linux = await w.up(OTHER, 'linux-small', LINUX);
    expect((await o.get(`/rentals/${linux.id}/logs`)).statusCode).toBe(404); // not offered for machines
  });

  it('keeps admin screens and actions behind the role and the second factor', async () => {
    const r = await w.up(STUDENT, 'linux-small', LINUX);
    for (const who of [await signIn(STUDENT, true), await signIn(ADMIN, false)]) {
      for (const p of ['/admin', '/admin/reports', '/admin/plans', '/admin/audit']) expect((await who.get(p)).statusCode).toBe(403);
      for (const p of [`/admin/rentals/${r.id}/stop`, `/admin/rentals/${r.id}/unlock`, `/admin/rentals/${r.id}/delete`, '/admin/users/stop', '/admin/controls', '/admin/controls/allow', `/admin/reports/${r.id}`, '/admin/plans/linux-small']) {
        expect((await who.post(p, { reason: 'x', scope: '*', do: 'stop', owner_sub: STUDENT.sub })).statusCode).toBe(403);
      }
    }
    expect((await w.get(r.id)).state).toBe('active');
    const a = await signIn(ADMIN, true);
    for (const p of ['/admin', `/admin?owner=${STUDENT.sub}`, '/admin/reports', '/admin/plans', '/admin/audit']) expect((await a.get(p)).statusCode).toBe(200);
    expect((await a.post('/admin/controls', { scope: '*', do: 'stop', reason: 'drill' })).statusCode).toBe(303);
    expect((await w.get(r.id)).state).toBe('stopped');
    expect((await app.inject('/')).body).toContain('New rentals paused: drill');
    expect((await a.post('/admin/controls/allow', { scope: '*', subs: STUDENT.sub })).statusCode).toBe(303);
    expect((await a.get('/admin')).body).toContain('1 person may still rent');
    expect((await (await signIn(STUDENT)).get('/')).body).toContain('You are on the list');
    for (const other of [await (await signIn(OTHER)).get('/'), await app.inject('/')]) expect(other.body).not.toMatch(new RegExp(`You are on the list|${STUDENT.sub}`));
  });

  it('takes abuse reports and escapes what people write', async () => {
    const s = await signIn(OTHER);
    expect((await s.get('/report')).statusCode).toBe(200);
    expect((await s.post('/report', { target: '<img src=x>', category: 'other', detail: '<script>alert(1)</script>' })).headers.location).toBe('/?notice=reported');
    const page = (await (await signIn(ADMIN, true)).get('/admin/reports')).body;
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).not.toMatch(/<script|<img src=x/);
  });

  it('tells teachers that it is free', async () => {
    const t = await signIn(TEACHER);
    expect((await t.get('/plans/linux-small')).body).toContain('Free for teachers');
  });
});
