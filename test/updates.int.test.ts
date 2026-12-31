import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Registry } from 'prom-client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashId, Oidc } from '../src/auth/oidc.js';
import { createHttpBackend, parseUpdate } from '../src/backends/http.js';
import { BackendError, type UpdateInfo } from '../src/backends/types.js';
import { KEY, LINUX, OTHER, SITE, STUDENT, World, sshKey, url } from './helpers.js';

const A = 'a'.repeat(40), B = 'b'.repeat(40);

describe('what hosting says about updates', () => {
  const good = { auto: true, phase: 'building', running_commit: A, updated_at: '2026-12-31T10:00:00Z', checked_at: '2026-12-31T10:05:00Z', failed: { commit: B, reason: 'npm failed' } };
  it('is read carefully, and is missing when hosting is older', () => {
    expect(parseUpdate(good)).toEqual({ ...good, updated_at: '2026-12-31T10:00:00.000Z', checked_at: '2026-12-31T10:05:00.000Z' });
    for (const x of [undefined, null, 'x', {}, { auto: 'yes' }]) expect(parseUpdate(x)).toBeUndefined();
    expect(parseUpdate({ auto: false, phase: 'flying', running_commit: '<b>', updated_at: 'soon', failed: { commit: 'x y', reason: 1 } })).toEqual({ auto: false, phase: null, running_commit: null, updated_at: null, checked_at: null, failed: null });
  });
  it('keeps a reason without a commit: then the repository is the problem', () => {
    expect(parseUpdate({ ...good, failed: { commit: null, reason: 'The repository is gone.' } })!.failed).toEqual({ commit: null, reason: 'The repository is gone.' });
  });
  it('uses the agreed addresses', async () => {
    const calls: unknown[] = [];
    const f = (async (u: string, i: RequestInit) => { calls.push([i.method, u, i.body]); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const b = createHttpBackend('hosting', 'http://h', async () => 't', f);
    await b.setAutoUpdate('r1', false);
    await b.setSshKey('r1', 'ssh-ed25519 AAAA');
    expect(calls).toEqual([['PUT', 'http://h/v1/rentals/r1/auto-update', '{"enabled":false}'], ['PUT', 'http://h/v1/rentals/r1/ssh-key', '{"ssh_public_key":"ssh-ed25519 AAAA"}']]);
  });
});

const suite = url ? describe : describe.skip;
suite('updates from the repository, and another SSH key', () => {
  const w = new World();
  let app: FastifyInstance;
  const make = () => buildApp({
    pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: 'http://o.test', clientId: 'c', scopes: 'openid', redirectUri: 'http://x/cb' }), registry: new Registry(), publicUrl: 'http://localhost:18400', cookieSecure: false,
    ledgerMode: 'stub', backendModes: {}, adminRequireMfa: true, logger: false, issuer: 'http://o.test',
  });
  beforeEach(async () => { await w.reset(50); app = await make(); });
  afterEach(() => app.close());
  afterAll(() => w.close());
  const signIn = async (u: { sub: string }) => {
    const id = randomUUID();
    await w.pool.query(`INSERT INTO sessions (id_hash, sub, email, roles, mfa, csrf, expires_at) VALUES ($1,$2,'a@example.test','{student}',false,'t', now() + interval '1 hour')`, [hashId(id), u.sub]);
    const cookie = `rs_session=${id}`;
    return {
      get: async (p: string) => (await app.inject({ url: p, headers: { cookie, accept: 'text/html' } })).body,
      post: (p: string, form: Record<string, string> = {}) => app.inject({ method: 'POST', url: p, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf: 't', ...form }).toString() }),
    };
  };
  /** Hosting answers this about updates from now on. */
  const says = (u: Partial<UpdateInfo> | undefined) => {
    const get = w.backends.hosting.get.bind(w.backends.hosting);
    w.backends.hosting.get = async (id) => { const { update: _u, ...b } = await get(id); return u ? { ...b, update: { auto: true, phase: null, running_commit: A, updated_at: null, checked_at: w.clock.toISOString(), failed: null, ...u } } : b; };
    (w.rentals as unknown as { looks: Map<string, unknown> }).looks.clear();
  };
  const notices = async () => (await w.pool.query(`SELECT 1 FROM outbox WHERE data->>'reason' = 'update_failed'`)).rowCount;
  const order = (o: Record<string, string>) => ({ request_id: randomUUID(), plan: 'host-small', src: 'git', git_url: 'https://git.example.test/a/b', app: 'follow', ...o });

  it('is on in the form, is ordered as chosen, and is not promised where hosting cannot do it', async () => {
    const s = await signIn(STUDENT);
    expect(await s.get('/hosting')).toMatch(/name="auto"[^>]* checked>/);
    const on = order({ auto: '1' }), off = order({ app: 'manual' });
    await s.post('/hosting', on);
    await s.post('/hosting', off);
    expect([(await w.get(on.request_id)).spec.auto_update, (await w.get(off.request_id)).spec.auto_update]).toEqual([true, false]);
    // Refused: the switch stays as it was left.
    expect((await s.post('/hosting', order({ app: 'x' }))).body).not.toMatch(/name="auto"[^>]* checked>/);
    const image = order({ app: 'image', src: 'image', docker_image: 'someone/app:1', auto: '1' });
    await s.post('/hosting', image);
    expect((await w.get(image.request_id)).spec).not.toHaveProperty('auto_update');
    await app.close();
    w.build({ autoUpdate: false });
    app = await make();
    expect(await s.get('/hosting')).not.toContain('name="auto"');
    expect(await s.get('/docs')).not.toContain('Update after every merge');
    const plain = await w.rent(OTHER, 'host-small', { ...SITE('plain'), auto: '1' });
    expect(plain.spec).not.toHaveProperty('auto_update');
  });

  it('shows the running version, switches, and keeps the choice with another repository', async () => {
    const r = await w.up(STUDENT, 'host-small', { ...SITE('follow'), auto: '1', git_ref: 'main' });
    const s = await signIn(STUDENT);
    const open = () => s.get(`/rentals?open=${r.id}`);
    expect(await open()).toMatch(/Update after every merge[^]*Branch main, running 67bc693[^]*checked [^]*aria-checked="true"/);
    expect((await s.post(`/rentals/${r.id}/auto-update`, { on: '0' })).headers.location).toContain('notice=auto_off');
    expect((await w.get(r.id)).spec.auto_update).toBe(false);
    expect((await w.backends.hosting.get(r.id)).update!.auto).toBe(false);
    expect(await open()).toMatch(/aria-checked="false"/);
    await s.post(`/rentals/${r.id}/auto-update`, { on: '1' });
    await w.rentals.changeSource(STUDENT, r.id, { git_url: 'https://git.example.test/a/other' });
    expect((await w.get(r.id)).spec).toMatchObject({ git_url: 'https://git.example.test/a/other', auto_update: true });
    expect((await (await signIn(OTHER)).post(`/rentals/${r.id}/auto-update`, { on: '0' })).statusCode).toBe(404);
    await w.rentals.changeSource(STUDENT, r.id, { src: 'image', docker_image: 'someone/app:1' });
    expect((await w.get(r.id)).spec).not.toHaveProperty('auto_update');
    expect(await open()).toContain('downloads the image again');
    await expect(w.rentals.autoUpdate(STUDENT, r.id, true)).rejects.toMatchObject({ code: 'not_offered' });
  });

  it('shows the steps while it updates, and the old version when it failed', async () => {
    const r = await w.up(STUDENT, 'host-small', { ...SITE('steps'), auto: '1' });
    const s = await signIn(STUDENT);
    says({ phase: 'building' });
    const moving = await s.get(`/rentals?open=${r.id}`);
    expect(moving).toMatch(/data-was="building"[^]*role="progressbar"[^]*aria-valuenow="2"[^]*spin b">Updating<\/span><span>Building, step 2 of 3/);
    expect(moving).toMatch(/type="submit" disabled>Updating/);
    expect(moving).toContain('<noscript><meta http-equiv="refresh"');
    expect(moving).toContain('href="https://steps.apps.example.org"'); // still online
    expect(JSON.parse(await s.get(`/v1/rentals/${r.id}/update`))).toEqual({ phase: 'building', running_commit: A, failed: false });
    expect((await app.inject(`/v1/rentals/${r.id}/update`)).statusCode).toBe(401);
    says({ failed: { commit: B, reason: 'npm run <build> ended with an error.' } });
    const failed = await s.get(`/rentals?open=${r.id}`);
    expect(failed).toMatch(/Update failed<\/span><span>Previous version online/);
    expect(failed).toContain('Update to commit bbbbbbb failed: npm run &lt;build&gt; ended with an error. See Logs. The next commit is tried automatically.');
    expect(failed).not.toContain('role="progressbar"');
  });

  it('sends one notice for a failed automatic update, not one per look, and none for one by hand', async () => {
    const r = await w.up(STUDENT, 'host-small', { ...SITE('notice'), auto: '1' });
    says({ failed: { commit: B, reason: 'x' } });
    await w.pass(1800, 60);
    expect(await notices()).toBe(1);
    says({ failed: { commit: 'c'.repeat(40), reason: 'x' } });
    await w.pass(300, 60);
    expect(await notices()).toBe(2);
    says({ failed: { commit: null, reason: 'The repository is gone.' } });
    await w.pass(600, 60);
    expect(await notices()).toBe(3);
    expect(await (await signIn(STUDENT)).get(`/rentals?open=${r.id}`)).toContain('No updates at the moment: The repository is gone.');
    await w.rentals.rebuild(STUDENT, r.id);
    says({ failed: { commit: 'd'.repeat(40), reason: 'x' } });
    await w.pass(300, 60);
    says({ auto: false, failed: { commit: 'e'.repeat(40), reason: 'x' } });
    await w.pass(300, 60);
    expect(await notices()).toBe(3);
  });

  it('offers only the button with an older hosting, and the last answer while it is silent', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('older'));
    const s = await signIn(STUDENT);
    w.backends.hosting.get = async () => { throw new BackendError(503, 'unavailable', 'down'); };
    expect(await s.get(`/rentals?open=${r.id}`)).toContain('running 67bc693');
    await w.pool.query('UPDATE rentals SET update_info = NULL WHERE id = $1', [r.id]);
    (w.rentals as unknown as { looks: Map<string, unknown> }).looks.clear();
    const old = await s.get(`/rentals?open=${r.id}`);
    expect(old).toContain('Update now deploys the newest commit');
    expect(old).not.toContain('role="switch"');
  });

  it('changes the SSH key while the machine runs, and logs no key', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    const s = await signIn(STUDENT);
    const key = sshKey('ssh-ed25519', Buffer.alloc(32, 9));
    const set = vi.spyOn(w.backends['linux-instances'], 'setSshKey');
    expect(await s.get(`/rentals?open=${r.id}`)).toContain('Change SSH key');
    expect((await s.post(`/rentals/${r.id}/ssh-key`, { ssh_public_key: 'ssh-dss AAAA' })).statusCode).toBe(400);
    expect((await (await signIn(OTHER)).post(`/rentals/${r.id}/ssh-key`, { ssh_public_key: key })).statusCode).toBe(404);
    expect(set).not.toHaveBeenCalled();
    expect((await s.post(`/rentals/${r.id}/ssh-key`, { ssh_public_key: `${key} me@laptop\n` })).headers.location).toContain('notice=ssh_key');
    expect(set.mock.calls).toEqual([[r.id, key]]);
    expect((await w.get(r.id)).spec.ssh_public_key).toBe(key);
    const log = JSON.stringify(await w.rentals.admin.auditLog(50, r.id));
    expect(log).toContain('"ssh_key"');
    for (const k of [key, KEY]) expect(log).not.toContain(k.split(' ')[1]);
    await w.rentals.pause(STUDENT, r.id);
    expect((await s.post(`/rentals/${r.id}/ssh-key`, { ssh_public_key: KEY })).body).toContain('Resume the instance first');
    await w.rentals.unpause(STUDENT, r.id);
    set.mockRejectedValueOnce(new BackendError(404, 'refused', 'Not found'));
    expect((await s.post(`/rentals/${r.id}/ssh-key`, { ssh_public_key: KEY })).body).toContain('does not support it yet');
    expect((await w.get(r.id)).spec.ssh_public_key).toBe(key);
    const site = await w.up(STUDENT, 'host-small', SITE('no-key'));
    expect((await s.post(`/rentals/${site.id}/ssh-key`, { ssh_public_key: KEY })).statusCode).toBe(404);
  });
});
