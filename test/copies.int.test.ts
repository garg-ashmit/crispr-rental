import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError } from '../src/backends/types.js';
import { DAY, HOUR, LINUX, OTHER, SITE, STUDENT, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;

suite('the last copy of a week', () => {
  const w = new World();
  beforeEach(() => w.reset(20));
  afterAll(() => w.close());

  const settle = async () => { for (let i = 0; i < 4; i++) { w.jump(31); await w.drain(); await w.rentals.exports.poll(); await w.rentals.lifecycle.purge(); } };
  const events = async (id: string) => (await w.pool.query<{ s: string; r: string }>(`SELECT data->>'state' AS s, data->>'reason' AS r FROM outbox WHERE data->>'rental_id' = $1 ORDER BY seq`, [id])).rows.map((e) => `${e.s}:${e.r}`);
  const mine = async () => (await w.rentals.mine(STUDENT.sub)).map((r) => r.id);

  it('copies, frees the platform, and starts again from the copy as a new rental', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('shop'));
    const put = vi.spyOn(w.backends.hosting, 'put');
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    const kept = await w.get(r.id);
    expect(kept).toMatchObject({ state: 'deleted', claim_name: 'shop', spec: { app: 'shop' } });
    expect((await w.backends.hosting.get(r.id)).state).toBe('deleted');
    expect(await events(r.id)).not.toContain('deleted:kept_long_enough'); // nothing is gone yet
    expect(await mine()).toEqual([r.id]);
    // The address stays reserved for the member while the copy is there.
    await expect(w.rent(OTHER, 'host-small', SITE('shop'))).rejects.toMatchObject({ code: 'name_taken' });

    const id = randomUUID();
    await expect(w.rentals.restartFromCopy(OTHER, r.id, id)).rejects.toMatchObject({ status: 404 });
    expect(await w.rentals.restartFromCopy(STUDENT, r.id, id)).toBe(id);
    expect(await w.rentals.restartFromCopy(STUDENT, r.id, id)).toBe(id); // pressed twice
    await expect(w.rentals.restartFromCopy(STUDENT, r.id, randomUUID())).rejects.toMatchObject({ code: 'not_restorable' });
    await w.drain(); w.jump(6); await w.drain();
    const [copy] = await w.rentals.exports.list(r.id);
    expect(put.mock.calls.at(-1)).toEqual([id, expect.objectContaining({ restore_from: copy!.backend_export_id, spec: expect.objectContaining({ app: 'shop' }) })]);
    expect(await w.get(id)).toMatchObject({ state: 'active', restored_rental: r.id, kind: 'website' });
    expect(await w.balance(STUDENT.sub)).toBe(18);
    expect(await mine()).toEqual([id]); // the old one is not offered a second time
  });

  it('deletes the copy after 7 days, and tells the member then', async () => {
    const r = await w.up(STUDENT, 'playground-free', LINUX);
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    await w.pass(6 * DAY, 6 * HOUR);
    expect(await mine()).toEqual([r.id]);
    await w.pass(DAY + HOUR, HOUR);
    expect(await mine()).toEqual([]);
    expect(await w.get(r.id)).toMatchObject({ spec: {}, claim_name: null, kept_until: null });
    expect((await events(r.id)).at(-1)).toBe('deleted:kept_long_enough');
    await expect(w.rentals.restartFromCopy(STUDENT, r.id, randomUUID())).rejects.toMatchObject({ code: 'not_restorable' });
  });

  it('deletes for good at once, with the copies, when the member wants that', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('gone'));
    const del = vi.spyOn(w.backends.hosting, 'delete');
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    expect(del.mock.calls).toEqual([[r.id]]);
    const [copy] = await w.rentals.exports.list(r.id);
    await w.rentals.remove(STUDENT, r.id);
    expect(del.mock.calls.at(-1)).toEqual([r.id, true]);
    await expect(w.rentals.exports.link(STUDENT.sub, r.id, copy!.id)).rejects.toMatchObject({ status: 410 });
    expect(await mine()).toEqual([]);
    await w.rent(OTHER, 'host-small', SITE('gone')); // the name is free again
  });

  it('keeps trying to delete the copies while the platform is silent', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('silent'));
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    const real = w.backends.hosting.delete;
    w.backends.hosting.delete = async () => { throw new BackendError(503, 'unavailable', 'down'); };
    await w.rentals.remove(STUDENT, r.id);
    expect(await w.get(r.id)).toMatchObject({ purge_copy: true });
    expect(await mine()).toEqual([]);
    w.backends.hosting.delete = real;
    expect(await w.rentals.lifecycle.purge()).toBe(1);
  });

  it('keeps the data itself when the copy fails, and starts again in place', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('too-big'));
    w.backends.hosting.exportStatus = async (_r, id) => ({ export_id: id, state: 'failed', message: 'The files are larger than 2 GB.' });
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', message: 'No backup: The files are larger than 2 GB.' });
    expect((await w.backends.hosting.get(r.id)).state).toBe('suspended');
    await w.rentals.resume(STUDENT, r.id, 1);
    await w.drain(); w.jump(3); await w.drain();
    expect((await w.get(r.id)).state).toBe('active');
  });

  it('waits for a copy that is still being made before anything is deleted', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    w.backends['linux-instances'].exportStatus = async (_r, id) => ({ export_id: id, state: 'running', message: '' });
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', message: 'Creating the backup.' });
    await expect(w.rentals.resume(STUDENT, r.id, 1)).rejects.toMatchObject({ code: 'copy_running' });
  });

  it('copies nothing that an admin stopped', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('evidence'));
    await w.rentals.admin.stop({ sub: 'admin', roles: ['admin'] }, r.id, 'abuse');
    await settle();
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', admin_locked: true });
    expect(await w.rentals.exports.list(r.id)).toEqual([]);
  });

  it('does not offer a restart where the platform cannot fill a new rental', async () => {
    w.build({ restoreBackends: [] });
    const r = await w.up(STUDENT, 'host-small', SITE('download-only'));
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    expect(w.rentals.restorable(await w.get(r.id))).toBe(false);
    await expect(w.rentals.restartFromCopy(STUDENT, r.id, randomUUID())).rejects.toMatchObject({ code: 'not_restorable' });
  });

  it('charges nothing and keeps the copy when the restart fails', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('again'));
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    const before = await w.balance(STUDENT.sub);
    w.backends.hosting.put = async () => { throw new BackendError(404, 'unknown_export', 'This backup does not exist.'); };
    const id = randomUUID();
    await w.rentals.restartFromCopy(STUDENT, r.id, id);
    await w.drain();
    expect((await w.get(id)).state).toBe('failed');
    expect(await w.balance(STUDENT.sub)).toBe(before);
    await w.rentals.remove(STUDENT, id);
    expect(await mine()).toEqual([r.id]);
  });

  it('makes one archive a day while it runs, and says when it is ready', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('daily'));
    await w.rentals.startExport(STUDENT, r.id);
    await w.rentals.exports.poll();
    expect((await events(r.id)).at(-1)).toBe('active:copy_ready');
    await expect(w.rentals.startExport(STUDENT, r.id)).rejects.toMatchObject({ status: 429 });
    w.jump(DAY);
    await w.rentals.startExport(STUDENT, r.id);
    // The last copy after it is another matter.
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    expect((await w.rentals.exports.list(r.id)).map((x) => x.requested_by)).toEqual(['system', STUDENT.sub, STUDENT.sub]);
  });

  it('removes the copies of a closed account', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('left'));
    await w.rentals.stop(STUDENT, r.id);
    await settle();
    const del = vi.spyOn(w.backends.hosting, 'delete');
    await w.rentals.forgetUser(STUDENT.sub);
    await w.rentals.lifecycle.purge();
    expect(del.mock.calls).toEqual([[r.id, true]]);
    expect((await w.get(r.id)).spec).toEqual({});
  });

  it('measures the bars once for all open pages, and only for the owner of something that runs', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    const now = vi.spyOn(w.backends['linux-instances'], 'usageNow');
    const a = await w.rentals.usageNow(STUDENT, r.id);
    expect(a.cpu_percent).toBeTypeOf('number');
    expect(await w.rentals.usageNow(STUDENT, r.id)).toEqual(a);
    expect(now).toHaveBeenCalledTimes(1);
    await expect(w.rentals.usageNow(OTHER, r.id)).rejects.toMatchObject({ status: 404 });
    await w.rentals.pause(STUDENT, r.id);
    expect(await w.rentals.usageNow(STUDENT, r.id)).toEqual({ cpu_percent: null, memory_percent: null });
  });
});
