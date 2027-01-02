import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { LedgerError } from '../src/ledger/client.js';
import { HOUR, LINUX, STUDENT, TEACHER, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;

suite('changePlan and paid vs free hours', () => {
  const w = new World();
  beforeEach(async () => { await w.reset(50); w.build({}, false); w.clock = new Date('2026-11-23T00:00:00Z'); });
  afterAll(() => w.close());

  const linux = () => w.backends['linux-instances'];

  it('refuses ended changePlan when the server is full without holding or losing tokens', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    await w.rentals.stop(STUDENT, r.id);
    await w.pool.query(`UPDATE service_places SET places = 0 WHERE backend = 'linux-instances'`);
    const before = await w.balance(STUDENT.sub);
    await expect(w.rentals.changePlan(STUDENT, r.id, 'playground-medium', randomUUID())).rejects.toMatchObject({ code: 'full' });
    expect(await w.balance(STUDENT.sub)).toBe(before);
    expect((await w.get(r.id)).state).toBe('stopped');
    expect((await w.get(r.id)).plan_slug).toBe('playground-small');
    expect((await w.calls(r.id)).filter((c) => c.startsWith('hold:6'))).toEqual([]);
  });

  it('releases the hold and keeps old plan when backend.put fails (live and ended)', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    const origPut = linux().put.bind(linux());
    const liveBefore = await w.balance(STUDENT.sub);
    linux().put = async () => { throw new Error('backend exploded'); };
    await expect(w.rentals.changePlan(STUDENT, r.id, 'playground-medium', randomUUID())).rejects.toMatchObject({ status: 503 });
    expect(await w.balance(STUDENT.sub)).toBe(liveBefore);
    expect((await w.get(r.id)).plan_slug).toBe('playground-small');
    expect((await w.calls(r.id)).some((c) => c.startsWith('release:'))).toBe(true);

    linux().put = origPut;
    await w.rentals.stop(STUDENT, r.id);
    await w.drain();
    const endedBefore = await w.balance(STUDENT.sub);
    linux().put = async () => { throw new Error('still down'); };
    await expect(w.rentals.changePlan(STUDENT, r.id, 'playground-medium', randomUUID())).rejects.toMatchObject({ status: 503 });
    expect(await w.balance(STUDENT.sub)).toBe(endedBefore);
    expect((await w.get(r.id)).state).toBe('stopped');
    expect((await w.get(r.id)).plan_slug).toBe('playground-small');
    linux().put = origPut;
  });

  it('does not touch the backend when the ledger hold fails', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    let puts = 0;
    const origPut = linux().put.bind(linux());
    const origHold = w.ledger.hold.bind(w.ledger);
    linux().put = async (...args) => { puts++; return origPut(...args); };
    w.ledger.hold = async () => { throw new LedgerError(503, 'unavailable', 'ledger down'); };
    try {
      await expect(w.rentals.changePlan(STUDENT, r.id, 'playground-medium', randomUUID())).rejects.toMatchObject({ status: 503 });
      expect(puts).toBe(0);
      expect((await w.get(r.id)).plan_slug).toBe('playground-small');
      expect(await w.balance(STUDENT.sub)).toBe(46);
    } finally {
      linux().put = origPut;
      w.ledger.hold = origHold;
    }
  });

  it('reverts backend and releases hold when settle fails on a live upgrade', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    const seen: number[] = [];
    const origPut = linux().put.bind(linux());
    const origSettle = w.ledger.settle.bind(w.ledger);
    linux().put = async (id, body) => { seen.push(body.plan.memory_mib); return origPut(id, body); };
    w.ledger.settle = async () => { throw new LedgerError(503, 'unavailable', 'ledger settle failed'); };
    try {
      await expect(w.rentals.changePlan(STUDENT, r.id, 'playground-medium', randomUUID())).rejects.toMatchObject({ status: 503 });
      expect(seen).toEqual([2048, 1024]); // resized up, then reverted back
      expect(await w.balance(STUDENT.sub)).toBe(46);
      expect((await w.get(r.id)).plan_slug).toBe('playground-small');
    } finally {
      linux().put = origPut;
      w.ledger.settle = origSettle;
    }
  });

  it('upgrades a running plan by holding the difference, resizing, settling, and ignores double click', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    await w.pass(3 * HOUR);
    const reqId = randomUUID();
    await w.rentals.changePlan(STUDENT, r.id, 'playground-medium', reqId);
    await w.rentals.changePlan(STUDENT, r.id, 'playground-medium', reqId); // double click
    expect(await w.balance(STUDENT.sub)).toBe(44); // 4 initially + 2 upgrade diff
    expect((await w.get(r.id)).plan_slug).toBe('playground-medium');
    expect((await w.get(r.id)).price_per_period).toBe(6);
    const left = Math.round((await w.rentals.hours.left(w.pool, await w.get(r.id)))! / HOUR);
    expect(left).toBe(17); // kept existing 3 h usage
  });

  it('ends paid Linux when hours run out, allows re-buying with same request_id idempotency', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    await w.pass(20 * HOUR + 20 * 60);
    expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'hours_used' });
    expect((await w.get(r.id)).delete_after).not.toBeNull();
    expect(w.rentals.renewable(await w.get(r.id))).toBe(false);

    const reqId = randomUUID();
    await w.rentals.changePlan(STUDENT, r.id, 'playground-small', reqId);
    await w.rentals.changePlan(STUDENT, r.id, 'playground-small', reqId); // double click
    await w.drain(); w.jump(3); await w.drain();
    const restarted = await w.get(r.id);
    expect(restarted).toMatchObject({ state: 'active', plan_slug: 'playground-small', delete_after: null });
    expect(await w.balance(STUDENT.sub)).toBe(42); // 4 + 4
    expect(Math.round((await w.rentals.hours.left(w.pool, restarted))! / HOUR)).toBe(20);
  });

  it('supports token-exempt roles with zero ledger calls', async () => {
    const r = await w.up(TEACHER, 'playground-small', LINUX);
    await w.rentals.changePlan(TEACHER, r.id, 'playground-large', randomUUID());
    expect((await w.get(r.id)).plan_slug).toBe('playground-large');
    expect(await w.calls(r.id)).toEqual([]);
  });
});
