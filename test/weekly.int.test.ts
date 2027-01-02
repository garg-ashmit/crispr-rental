import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DAY, HOUR, LINUX, OTHER, SITE, STUDENT, TEACHER, WEEK, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;

suite('plans by the week', () => {
  const w = new World();
  // Without storage for copies: the data itself stays on the platform for the 7 days. With storage: copies.int.test.ts
  beforeEach(async () => { await w.reset(10); w.build({}, false); });
  afterAll(() => w.close());

  it('charges the whole week when it starts, and nothing before', async () => {
    const r = await w.rent(STUDENT, 'host-medium', SITE('solo'));
    expect(await w.periods(r.id)).toEqual(['held:null']);
    await w.drain(); w.jump(6); await w.drain();
    expect(await w.periods(r.id)).toEqual(['settled:2']);
    expect(await w.balance(STUDENT.sub)).toBe(8);
    await w.rentals.stop(STUDENT, r.id); // no part of it comes back
    await w.drain();
    expect(await w.balance(STUDENT.sub)).toBe(8);
  });

  it('costs nothing when it never started', async () => {
    const r = await w.rent(STUDENT, 'host-large', SITE('fail-app'));
    await w.drain(); w.jump(6); await w.drain();
    expect((await w.get(r.id)).state).toBe('failed');
    expect(await w.periods(r.id)).toEqual(['released:0']);
    expect(await w.balance(STUDENT.sub)).toBe(10);
  });

  it('ends after the week, is kept for 7 days and then deleted', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('short'));
    await w.pass(6 * DAY - HOUR, 6 * HOUR);
    expect((await w.get(r.id)).state).toBe('active');
    await w.pass(2 * HOUR, HOUR);
    expect((await w.get(r.id)).state).toBe('expiring');
    await w.pass(DAY, HOUR);
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'time_used_up' });
    await w.pass(6 * DAY, 6 * HOUR);
    expect((await w.get(r.id)).state).toBe('stopped');
    await w.pass(DAY + HOUR, HOUR);
    expect((await w.get(r.id)).state).toBe('deleted');
    expect(await w.balance(STUDENT.sub)).toBe(9);
  });

  it('renews once, on the last day, for the price agreed when renting', async () => {
    const r = await w.up(STUDENT, 'host-medium', SITE('again'));
    const id = () => crypto.randomUUID();
    await expect(w.rentals.renew(STUDENT, r.id, id())).rejects.toMatchObject({ code: 'too_early' });
    await w.pool.query(`UPDATE plans SET units_per_period = 9, display_tokens_per_period = 9 WHERE slug = 'host-medium'`);
    try {
      await w.pass(6 * DAY + HOUR, 6 * HOUR);
      await w.rentals.renew(STUDENT, r.id, id());
      await w.rentals.renew(STUDENT, r.id, id()); // pressed twice: still one week
      expect((await w.get(r.id)).periods_planned).toBe(2);
      expect(await w.balance(STUDENT.sub)).toBe(8); // charged when the new week begins
      await w.pass(DAY, HOUR);
      expect(await w.balance(STUDENT.sub)).toBe(6);
      expect(await w.periods(r.id)).toEqual(['settled:2', 'settled:2']);
      expect((await w.get(r.id)).state).toBe('active');
    } finally {
      await w.pool.query(`UPDATE plans SET units_per_period = 2, display_tokens_per_period = 2 WHERE slug = 'host-medium'`);
    }
  });

  it('refuses a renewal the balance does not cover', async () => {
    await w.reset(6); w.build({}, false);
    const r = await w.up(STUDENT, 'host-large', SITE('pricey'));
    await w.pass(6 * DAY + HOUR, 6 * HOUR);
    await expect(w.rentals.renew(STUDENT, r.id, crypto.randomUUID())).rejects.toMatchObject({ code: 'insufficient_funds' });
  });

  it('gives a renewed week without tokens hours, not days', async () => {
    await w.reset(6); w.build({}, false);
    const r = await w.up(STUDENT, 'host-large', SITE('grace'));
    await w.pool.query('UPDATE rentals SET periods_planned = 2 WHERE id = $1', [r.id]);
    await w.pass(WEEK + HOUR, HOUR);
    expect((await w.get(r.id)).grace_until).not.toBeNull();
    await w.pass(6 * HOUR, HOUR);
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'no_tokens' });
  });

  it('never asks the ledger for a free plan, also when it is renewed', async () => {
    const r = await w.up(STUDENT, 'host-free', SITE('gratis'));
    await w.pass(6 * DAY + HOUR, 6 * HOUR);
    await w.rentals.renew(STUDENT, r.id, crypto.randomUUID());
    await w.pass(DAY, HOUR);
    expect((await w.get(r.id)).state).toBe('active');
    expect(await w.calls(r.id)).toEqual([]);
    expect(await w.balance(STUDENT.sub)).toBe(10);
  });

  it('allows one free website, one free instance and three rentals in all', async () => {
    const site = await w.up(STUDENT, 'host-free', SITE('first'));
    await expect(w.rent(STUDENT, 'host-free', SITE('second'))).rejects.toMatchObject({ code: 'free_limit' });
    await w.up(STUDENT, 'playground-free', LINUX);
    await expect(w.rent(STUDENT, 'playground-free', LINUX)).rejects.toMatchObject({ code: 'free_limit' });
    await w.up(STUDENT, 'host-small', SITE('third'));
    await expect(w.rent(STUDENT, 'host-small', SITE('fourth'))).rejects.toMatchObject({ code: 'limit_reached' });
    await w.rentals.stop(STUDENT, site.id);
    await w.up(STUDENT, 'host-free', SITE('second'));
    await expect(w.rentals.resume(STUDENT, site.id, 1)).rejects.toMatchObject({ code: 'limit_reached' }); // the old free one waits
    await w.up(OTHER, 'host-free', SITE('other'));
  });

  it('is free for teachers on every plan', async () => {
    const r = await w.up(TEACHER, 'playground-large', LINUX);
    expect(await w.periods(r.id)).toEqual(['free:8']);
    expect(await w.calls(r.id)).toEqual([]);
  });

  it('starts an ended service again in place, with its data, for a new week', async () => {
    const r = await w.up(STUDENT, 'host-small', SITE('back'));
    await w.rentals.stop(STUDENT, r.id);
    await w.pass(3 * DAY, DAY);
    await w.rentals.resume(STUDENT, r.id, 1);
    await w.drain(); w.jump(3); await w.drain();
    const now = await w.get(r.id);
    expect(now).toMatchObject({ state: 'active', pending_op: 'resume', delete_after: null });
    expect(Math.round((now.active_until!.getTime() - w.clock.getTime()) / 1000)).toBeCloseTo(WEEK, -1);
    expect(await w.balance(STUDENT.sub)).toBe(8);
  });
});
