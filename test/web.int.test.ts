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
  const make = () => buildApp({
    pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: 'http://oidc.test', clientId: 'rental-service', scopes: 'openid', redirectUri: 'http://x/cb' }),
    registry: new Registry(), publicUrl: 'http://localhost:18400', cookieSecure: false, ledgerMode: 'stub', backendModes: { hosting: 'stub' }, adminRequireMfa: true, logger: false,
    issuer: 'http://oidc.test/crisper', links: [['Crispr One', 'http://one.test/'], ['Rentals', 'http://rent.test/']],
  });
  beforeEach(async () => { await w.reset(); app = await make(); });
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

  it('serves health, metrics, its two files and the open pages, with no script inside a page', async () => {
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect((await app.inject('/readyz')).statusCode).toBe(200);
    expect((await app.inject('/metrics')).body).toContain('rentals{state="active"}');
    for (const path of ['/hosting', '/linux', '/games', '/docs']) {
      const p = await app.inject({ url: path, headers: { accept: 'text/html' } });
      expect(p.statusCode).toBe(200);
      expect(p.headers['content-security-policy']).toContain("default-src 'none'; script-src 'self'");
      expect(p.headers['content-security-policy']).toContain("form-action 'self' http://oidc.test;");
      expect(p.body).toContain('http://one.test/help');
      expect(p.body.replace(/<script type="module" src="\/assets\/app\.js\?v=[0-9a-f]{10}"><\/script>/, '')).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
      for (const file of p.body.match(/\/assets\/app\.(css|js)\?v=[0-9a-f]+/g)!) expect((await app.inject(file)).headers['cache-control']).toContain('immutable');
    }
    expect((await app.inject('/')).headers.location).toBe('/hosting');
    expect((await app.inject('/plans/playground-small')).headers.location).toBe('/linux?plan=playground-small');
    expect((await app.inject('/deploy?git_url=https://git.example.test/a/b')).headers.location).toBe('/hosting?git_url=https%3A%2F%2Fgit.example.test%2Fa%2Fb');
    expect((await app.inject('/hosting?git_url=%22%3E%3Cb%3E')).body).toContain('value="&quot;&gt;&lt;b&gt;"');
  });

  const order = (o: Record<string, string> = {}) => ({ plan: 'host-small', src: 'git', app: 'my-site', git_url: 'https://git.example.test/a/site.git', request_id: randomUUID(), ...o });

  it('orders a website, manages it, deletes it with its data kept, and then for good', async () => {
    const s = await signIn(STUDENT);
    expect((await s.get('/')).headers.location).toBe('/rentals');
    const page = (await s.get('/hosting')).body;
    expect(page).toMatch(/Free<\/b>[^]*¼ CPU, 128 MB memory[^]*Large<\/b>[^]*4 tokens<small>per week/);
    expect(page).toContain('10 tokens</a>');
    const f = order();
    expect((await s.post('/hosting', f, 'wrong')).statusCode).toBe(403);
    // Refused: the same page again, with what was typed.
    const no = await s.post('/hosting', { ...f, git_url: '', env: 'A="<b>"' });
    expect([no.statusCode, no.body.includes('Git repository address is required'), no.body.includes('value="my-site"'), no.body.includes('A=&quot;&lt;b&gt;&quot;')]).toEqual([400, true, true, true]);
    expect((await s.post('/hosting', f)).headers.location).toBe(`/rentals?open=${f.request_id}&notice=rented#r-${f.request_id}`);
    const id = f.request_id;
    const list = async (open = false) => (await s.get(`/rentals${open ? `?open=${id}` : ''}`)).body;
    expect(await list()).toContain('Being deployed');
    await w.drain(); w.jump(6); await w.drain();
    expect(await list()).toMatch(/Hosting, Small<\/span>[^]*Paid until Fri, 27 Nov<\/span><span>1 token per week/);
    expect(await list()).toContain('href="https://my-site.apps.example.org"');
    const open = await list(true);
    for (const t of ['Environment variables (0)', 'simulated log', 'simulated build log', 'Redeploy', 'Tokens for the current week are not returned.']) expect(open).toContain(t);
    expect(open).not.toContain('Renew');

    await s.post(`/rentals/${id}/env`, { env: 'A=1\nB=2' });
    await s.post(`/rentals/${id}/env`, [['unset', 'A'], ['unset', 'B'], ['env', 'C=3']]);
    expect((await w.get(id)).env_names).toEqual(['C']);
    expect((await s.post(`/rentals/${id}/restart`)).headers.location).toContain('notice=restarted');
    expect((await s.post(`/rentals/${id}/rebuild`)).headers.location).toContain('notice=rebuild');
    await s.post(`/rentals/${id}/source`, { root_dir: 'apps/web', git_url: 'https://git.example.test/a/site.git', git_ref: 'v2' });
    expect((await w.get(id)).spec).toEqual({ app: 'my-site', port: 8080, root_dir: 'apps/web', git_ref: 'v2', git_url: 'https://git.example.test/a/site.git' });

    expect((await s.post(`/rentals/${id}/stop`)).headers.location).toBe('/rentals?notice=stopped');
    expect(await list()).toMatch(/Ended in the last 7 days[^]*my-site[^]*Deleted on Fri, 27 Nov/);
    expect(await list()).toContain('You have no active rentals.');
    expect((await s.post(`/rentals/${id}/delete`)).statusCode).toBe(400);
    await s.post(`/rentals/${id}/delete`, { sure: 'yes' });
    expect((await w.get(id)).state).toBe('deleted');
    expect(await list()).toMatch(/Show history[^]*<b>my-site<\/b>[^]*20 Nov to 20 Nov<\/td><td>1 token/);
  });

  it('takes a Docker image and refuses what cannot run', async () => {
    const s = await signIn(STUDENT);
    const f = order({ src: 'image', docker_image: 'someone/app:1.0', port: '3000', git_url: '' });
    expect((await s.post('/hosting', { ...f, port: '80' })).body).toContain('administrator rights');
    for (const bad of ['localhost/x', '10.0.0.5/x', 'registry.example.com:5000/x', 'a b', 'docker.io/x;rm']) expect((await s.post('/hosting', { ...f, docker_image: bad })).statusCode).toBe(400);
    await s.post('/hosting', f);
    expect((await w.get(f.request_id)).spec).toEqual({ app: 'my-site', image: 'docker.io/someone/app:1.0', port: 3000 });
    await w.drain(); w.jump(6); await w.drain();
    await s.post(`/rentals/${f.request_id}/source`, { src: 'image', docker_image: 'ghcr.io/someone/app:2.0', port: '' });
    expect((await w.get(f.request_id)).spec).toEqual({ app: 'my-site', image: 'ghcr.io/someone/app:2.0', port: 8080 });
  });

  it('says while typing whether a name is free, and has a free one ready', async () => {
    await w.rent(OTHER, 'host-small', SITE('chess'));
    const s = await signIn(STUDENT);
    const ask = async (n: string) => (await s.get(`/v1/names/${encodeURIComponent(n)}`)).json();
    expect(await ask('checkers')).toEqual({ state: 'free' });
    expect(await ask('Chess')).toEqual({ state: 'taken', suggestion: 'chess-2' });
    await w.pool.query(`UPDATE sessions SET name = 'Mira Bérg!'`);
    expect(await ask('chess')).toEqual({ state: 'taken', suggestion: 'chess-mira-berg' });
    for (const n of ['a', 'staff', 'sign-in', 'x--y', '<b>']) expect((await ask(n)).state).toBe('invalid');
    expect((await app.inject('/v1/names/chess')).statusCode).toBe(401);
    expect((await s.post('/hosting', order({ app: 'chess' }))).body).toContain('This name is taken');
    expect(await w.balance(STUDENT.sub)).toBe(10);
  });

  it('rents game servers on the same plans, but not on the free one', async () => {
    const s = await signIn(STUDENT);
    const page = (await s.get('/games')).body;
    expect(page).toContain('Deploy game server');
    expect(page).not.toContain('value="host-free"');
    expect((await s.post('/games', order({ plan: 'host-free' }))).statusCode).toBe(400);
    const f = order({ app: 'star-chaser', plan: 'host-large' });
    await s.post('/games', f);
    expect(await w.get(f.request_id)).toMatchObject({ kind: 'game', backend: 'hosting' });
    expect((await s.get('/rentals')).body).toContain('Game server, Large');
  });

  it('starts one free Linux instance, without the system that is too big for it', async () => {
    const s = await signIn(STUDENT);
    const linux = w.backends['linux-instances'];
    linux.images = async () => [{ id: 'kali', name: 'Kali <b>', note: 'Own systems & targets only.' }, { id: 'fedora-44', name: 'Fedora 44', note: '' }];
    const page = (await s.get('/linux')).body;
    expect(page).toContain('value="kali" checked><span><b>Kali &lt;b&gt;</b><small>Own systems &amp; targets only.</small>');
    expect(page).toContain('.oform:has(#p-playground-free:checked) [data-os="fedora-44"]');
    expect(page).toMatch(/7 hours per week, 5 GB storage[^]*20 hours per week, 10 GB storage/);
    const f = { plan: 'playground-free', image: 'fedora-44', ssh_public_key: LINUX.ssh_public_key, request_id: randomUUID() };
    expect((await s.post('/linux', f)).body).toContain('Fedora 44 requires a larger plan.');
    await s.post('/linux', { ...f, image: 'kali' });
    await w.drain(); w.jump(6); await w.drain();
    const open = (await s.get(`/rentals?open=${f.request_id}`)).body;
    expect(open).toContain('ssh -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes -p ');
    expect(open).toContain('data-said="SSH command copied"');
    expect(open).toContain('system started, Kali &lt;b&gt;');
    expect((await s.get('/linux')).body).toContain('Delete your free instance first');
    const second = await s.post('/linux', { ...f, image: 'kali', request_id: randomUUID() });
    expect([second.statusCode, second.body.includes('Only one free instance is possible')]).toEqual([409, true]);
    expect((await s.post('/linux', { ...f, plan: 'playground-small', image: 'fedora-44', request_id: randomUUID() })).statusCode).toBe(303);
  });

  it('serves the last list of systems, or two old ones, while the platform cannot say', async () => {
    const s = await signIn(STUDENT);
    const page = async () => (await s.get('/linux')).body;
    const lists = () => (w.rentals as unknown as { lists: Map<string, { until: number }> }).lists;
    const linux = w.backends['linux-instances'];
    let asked = 0;
    linux.images = async () => { asked++; return [{ id: 'kali', name: 'Kali', note: '' }]; };
    await page();
    linux.images = async () => { asked++; throw new BackendError(503, 'unavailable', 'down'); };
    for (const l of lists().values()) l.until = 0;
    expect(await page()).toContain('value="kali"');
    await page();
    expect(asked).toBe(2); // a silent platform is not asked for every page
    lists().clear();
    expect(await page()).toMatch(/value="ubuntu-24.04" checked[^]*value="debian-12"/);
    linux.images = async () => { throw new BackendError(404, 'not_found', 'Not found'); };
    lists().clear();
    expect(await page()).toContain('value="debian-12"');
    linux.images = async () => [];
    lists().clear();
    expect(await page()).toContain('No system can be chosen at the moment');
  });

  it('shows the address of a site as a link only when somebody answers there', async () => {
    const s = await signIn(STUDENT);
    const r = await w.rent(STUDENT, 'host-free', SITE('early'));
    const both = async () => [(await s.get(`/rentals?open=${r.id}`)).body, (await s.get('/rentals')).body];
    const closed = async () => {
      const [open, list] = await both();
      expect(open).toContain('https://early.apps.example.org<br><span class="by">opens when it is ready</span>');
      for (const b of [open!, list!]) { expect(b).not.toContain('href="https://early.apps.example.org'); expect(b).toContain('http-equiv="refresh"'); }
    };
    const open = async () => { for (const b of await both()) { expect(b).toContain('href="https://early.apps.example.org'); expect(b).not.toContain('opens when it is ready'); expect(b).not.toContain('http-equiv="refresh"'); } };
    await closed();
    await w.drain();
    await closed();
    w.jump(6); await w.drain();
    await open();
    await w.pool.query(`UPDATE rentals SET backend_state = 'pending' WHERE id = $1`, [r.id]); // it starts again while it is paid for
    await closed();
    await w.pool.query(`UPDATE rentals SET backend_state = 'running' WHERE id = $1`, [r.id]);
    await open();
    await w.rentals.stop(STUDENT, r.id);
    for (const b of await both()) expect(b).not.toContain('href="https://early.apps.example.org');
  });

  it('shows a rental and its tools only to the member who rents it', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('private-app'));
    const o = await signIn(OTHER);
    for (const path of ['', '/logs', `/builds/${r.id}`]) expect((await o.get(`/rentals/${r.id}${path}`)).statusCode).toBe(404);
    expect((await o.get(`/rentals?open=${r.id}`)).body).not.toContain('private-app');
    for (const a of ['stop', 'resume', 'renew', 'extend', 'restart', 'env', 'rebuild', 'source', 'export', 'delete']) {
      const res = await o.post(`/rentals/${r.id}/${a}`, { sure: 'yes', env: 'A=1', request_id: randomUUID(), periods: '1', git_url: 'https://git.example.test/x/y.git' });
      expect([a, res.statusCode]).toEqual([a, 404]);
    }
    expect((await w.get(r.id)).state).toBe('active');
    expect((await (await signIn(STUDENT)).get(`/rentals/${r.id}`)).headers.location).toBe(`/rentals?open=${r.id}#r-${r.id}`);
    const admin = await signIn(ADMIN, true);
    expect((await admin.get(`/rentals/${r.id}`)).body).toContain('Audit log of this rental');
    expect((await admin.get(`/rentals/${r.id}/logs`)).statusCode).toBe(404); // logs may hold private data
    expect((await (await signIn(ADMIN, false)).get(`/rentals/${r.id}`)).statusCode).toBe(404);
    expect((await app.inject('/v1/rentals')).headers['content-type']).toContain('application/problem+json');
  });

  it('renews with one press, and only on the last day', async () => {
    const r = await w.up(STUDENT, 'host-medium', SITE('weekly'));
    const s = await signIn(STUDENT);
    const page = async () => (await s.get(`/rentals?open=${r.id}`)).body;
    expect((await s.post(`/rentals/${r.id}/renew`, { request_id: randomUUID() })).statusCode).toBe(409);
    await w.pass(6 * 86_400 + 3600, 6 * 3600);
    expect(await page()).toMatch(/Ends today|Paid until/);
    expect(await page()).toContain('Renew for one week');
    expect((await s.post(`/rentals/${r.id}/renew`, { request_id: randomUUID() })).headers.location).toContain('notice=renewed');
    expect(await page()).not.toContain('Renew for one week');
    expect(await page()).toContain('Renewed until Fri, 4 Dec');
  });

  it('pauses and resumes an instance, and shows the hours that are left', async () => {
    w.clock = new Date('2026-11-23T00:00:00Z');
    const r = await w.up(STUDENT, 'playground-free', LINUX);
    const s = await signIn(STUDENT);
    await w.pass(2.5 * 3600);
    expect((await s.get('/rentals')).body).toMatch(/4 h \d\d min left<\/span><span>this week/);
    expect((await s.get('/linux')).body).toMatch(/Free hours this week: 4 h \d\d min of 7 hours remaining/);
    expect((await s.post(`/rentals/${r.id}/pause`)).headers.location).toBe('/rentals?notice=paused');
    const page = (await s.get(`/rentals?open=${r.id}`)).body;
    expect(page).toMatch(/Paused<\/span><span>Files are preserved[^]*>Resume</);
    expect(page).toContain('paused, files preserved');
    expect(page).not.toContain('Copy SSH command');
    expect((await s.post(`/rentals/${r.id}/unpause`)).headers.location).toBe('/rentals?notice=unpaused');
    await w.pool.query(`UPDATE running_hours SET seconds = 7 * 3600`);
    await w.rentals.stop(STUDENT, r.id);
    const used = (await s.get('/linux')).body;
    expect(used).toContain('0 of 7 hours remaining');
    expect(used).toMatch(/id="p-playground-free"[^>]* disabled>[^]*weekly hours used/);
    expect(used).toMatch(/id="p-playground-small"[^>]* checked>/);
  });

  it('says how full it is, and takes orders into the queue', async () => {
    const s = await signIn(STUDENT);
    expect((await s.get('/linux')).body).toContain('15 of 15 instances available');
    w.backends.hosting.capacity = async () => ({ state: 'busy' });
    w.build(); await app.close();
    app = await make();
    const busy = (await (await signIn(STUDENT)).get('/hosting')).body;
    expect(busy).toContain('The server is under high load.');
    expect(busy).toMatch(/id="p-host-small"[^>]* disabled>[^]*high server load/);
    expect((await s.post('/hosting', order())).statusCode).toBe(409);
    await w.pool.query(`UPDATE service_places SET places = 0 WHERE backend = 'linux-instances'`);
    const full = (await s.get('/linux')).body;
    expect(full).toContain('name="join" value="1">Join the queue</button><p class="fine">Nobody is ahead of you.');
    const f = { plan: 'playground-small', image: 'debian-12', ssh_public_key: LINUX.ssh_public_key, request_id: randomUUID() };
    expect((await s.post('/linux', f)).body).toContain('You may join the queue.');
    expect((await s.post('/linux', { ...f, join: '1' })).headers.location).toBe('/rentals?notice=queued');
    expect((await s.get('/rentals')).body).toMatch(/Debian 12<\/b>[^]*Queued<\/span><span>You are next/);
    expect((await s.get('/linux')).body).toContain('You are in the queue');
    await w.pool.query(`UPDATE service_places SET places = 15 WHERE backend = 'linux-instances'`);
    await w.rentals.advanceQueue();
    const mine = (await s.get('/rentals')).body;
    const start = /action="(\/queue\/[^"]+\/start)"/.exec(mine)![1]!;
    expect((await (await signIn(OTHER)).post(start)).statusCode).toBe(404);
    expect((await s.post(start)).headers.location).toContain('notice=rented');
    expect((await w.rentals.mine(STUDENT.sub)).length).toBe(1);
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
    expect((await app.inject('/linux')).body).toContain('New rentals are paused: drill');
    expect((await a.post('/admin/controls/allow', { scope: '*', subs: STUDENT.sub })).statusCode).toBe(303);
    expect((await a.get('/admin')).body).toContain('1 person may still rent');
    expect((await (await signIn(STUDENT)).get('/linux')).body).toContain('You are on the list');
    for (const other of [await (await signIn(OTHER)).get('/linux'), await app.inject('/linux')]) expect(other.body).not.toMatch(new RegExp(`You are on the list|${STUDENT.sub}`));
  });

  it('takes abuse reports and escapes what people write', async () => {
    const s = await signIn(OTHER);
    expect((await s.get('/report')).statusCode).toBe(200);
    expect((await s.post('/report', { target: '<img src=x>', category: 'other', detail: '<script>alert(1)</script>' })).headers.location).toBe('/rentals?notice=reported');
    const page = (await (await signIn(ADMIN, true)).get('/admin/reports')).body;
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).not.toMatch(/<script>|<img src=x/);
  });
});
