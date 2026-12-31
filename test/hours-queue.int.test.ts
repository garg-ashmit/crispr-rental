import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Capacity } from '../src/backends/types.js';
import { weekStart } from '../src/rentals/hours.js';
import { DAY, HOUR, LINUX, OTHER, SITE, STUDENT, TEACHER, World, url } from './helpers.js';

describe('the week', () => {
  const at = (s: string, tz = 'Asia/Kolkata') => weekStart(new Date(s), tz).toISOString();
  it('starts on Monday 00:00 of the campus, not of UTC', () => {
    expect(at('2026-12-31T10:00:00Z')).toBe('2026-12-27T18:30:00.000Z');
    expect(at('2026-12-27T18:29:59Z')).toBe('2026-12-20T18:30:00.000Z');
    expect(at('2026-12-27T18:30:00Z')).toBe('2026-12-27T18:30:00.000Z');
  });
  it('is right in a week in which the clocks change', () => {
    expect(at('2026-03-29T20:00:00Z', 'Europe/Berlin')).toBe('2026-03-22T23:00:00.000Z');
    expect(at('2026-03-30T10:00:00Z', 'Europe/Berlin')).toBe('2026-03-29T22:00:00.000Z');
  });
});

const suite = url ? describe : describe.skip;
suite('hours, queue and load', () => {
  const w = new World();
  // Monday 2026-11-23, 05:30 in Kolkata
  beforeEach(async () => { await w.reset(50); w.clock = new Date('2026-11-23T00:00:00Z'); });
  afterAll(() => w.close());

  const linux = () => w.backends['linux-instances'];
  const person = (n: number) => ({ sub: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`, email: `p${n}@example.test`, roles: ['student'] });
  const places = (backend: string, n: number | null, paidOnly = 0) => w.pool.query('UPDATE service_places SET places = $2, paid_only = $3 WHERE backend = $1', [backend, n, paidOnly]);
  const says = (backend: 'hosting' | 'linux-instances', c: Capacity) => { w.backends[backend].capacity = async () => c; w.build(); };
  const queue = async (sub: string) => (await w.pool.query('SELECT state, message, input, rental_id FROM queue_entries WHERE owner_sub = $1 ORDER BY seq', [sub])).rows;
  const notices = async () => (await w.pool.query<{ r: string }>(`SELECT data->>'reason' AS r FROM outbox WHERE data->>'reason' LIKE 'hours%' OR data->>'reason' LIKE 'queue%' ORDER BY seq`)).rows.map((x) => x.r);

  describe('running hours', () => {
    it('counts only what runs, tells at 60 and 10 minutes, pauses at zero and deletes nothing', async () => {
      const r = await w.up(STUDENT, 'playground-free', LINUX);
      await w.pass(3 * HOUR);
      await w.rentals.pause(STUDENT, r.id);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', pause_reason: 'member', backend_state: 'suspended' });
      await w.pass(5 * HOUR); // paused: nothing is counted
      const left = async () => Math.round((await w.rentals.hours.left(w.pool, await w.get(r.id)))! / 60);
      expect(await left()).toBeGreaterThanOrEqual(4 * 60 - 1);
      expect(await w.rentals.unpause(STUDENT, r.id)).toBe('started');
      await w.pass(2 * HOUR + 50 * 60);
      expect(await notices()).toEqual([]);
      await w.pass(20 * 60);
      expect(await notices()).toEqual(['hours_60_left']);
      await w.pass(45 * 60);
      expect(await notices()).toEqual(['hours_60_left', 'hours_10_left']);
      await w.pass(20 * 60);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', pause_reason: 'hours', backend_state: 'suspended', delete_after: null });
      expect(await left()).toBe(0);
      await expect(w.rentals.unpause(STUDENT, r.id)).rejects.toMatchObject({ code: 'hours_used' });
      // A new free machine does not bring new hours.
      await w.rentals.stop(STUDENT, r.id);
      await expect(w.rent(STUDENT, 'playground-free', LINUX)).rejects.toMatchObject({ code: 'hours_used' });
      await w.up(OTHER, 'playground-free', LINUX);
    });

    it('starts again at the full number on Monday, without what was left over', async () => {
      const r = await w.up(STUDENT, 'playground-free', LINUX);
      await w.pass(2 * HOUR);
      await w.rentals.pause(STUDENT, r.id);
      await w.pass(300);
      w.clock = new Date('2026-11-29T18:31:00Z'); // Monday, 00:01
      expect(await w.rentals.hours.left(w.pool, await w.get(r.id))).toBe(7 * HOUR);
      expect(await w.rentals.unpause(STUDENT, r.id)).toBe('started');
    });

    it('splits a report that reaches over Monday midnight', async () => {
      const r = { id: randomUUID(), owner_sub: STUDENT.sub, price_per_period: 0 };
      await w.rentals.hours.add(w.pool, r, new Date('2026-11-29T18:20:00Z'), new Date('2026-11-29T18:40:00Z'), 1000);
      expect((await w.pool.query('SELECT week_start, seconds::int AS s FROM running_hours ORDER BY 1')).rows).toEqual([{ week_start: new Date('2026-11-22T18:30:00Z'), s: 500 }, { week_start: new Date('2026-11-29T18:30:00Z'), s: 500 }]);
    });

    it('keeps paid hours with what was paid for', async () => {
      const a = await w.up(STUDENT, 'playground-small', LINUX);
      await w.pass(4 * HOUR);
      const b = await w.up(STUDENT, 'playground-small', LINUX);
      const left = async (id: string) => Math.round((await w.rentals.hours.left(w.pool, await w.get(id)))! / HOUR);
      expect([await left(a.id), await left(b.id)]).toEqual([16, 20]);
      expect(await w.balance(STUDENT.sub)).toBe(42);
    });

    it('takes a machine that went to sleep as paused, but one the platform stopped as stopped', async () => {
      const r = await w.up(STUDENT, 'playground-small', LINUX);
      const get = linux().get.bind(linux());
      linux().get = async (id) => ({ ...(await get(id)), state: 'suspended', reason: 'idle' });
      await w.pass(120, 60);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', pause_reason: 'idle' });
      const o = await w.up(OTHER, 'playground-small', LINUX).catch(() => undefined);
      expect(o).toBeDefined();
      linux().get = get;
      const s = await w.up(TEACHER, 'playground-small', LINUX);
      linux().get = async (id) => ({ ...(await get(id)), state: 'suspended' });
      await w.pass(120, 60);
      expect(await w.get(s.id)).toMatchObject({ state: 'stopped', stop_reason: 'platform_stopped' });
    });

    it('says so when the platform does not pause, and changes nothing', async () => {
      const r = await w.up(STUDENT, 'playground-small', LINUX);
      const { suspend } = linux();
      linux().suspend = async () => { throw new Error('down'); };
      await expect(w.rentals.pause(STUDENT, r.id)).rejects.toThrow();
      expect((await w.get(r.id)).paused_at).toBeNull();
      linux().suspend = suspend;
      await expect(w.rentals.pause(OTHER, r.id)).rejects.toMatchObject({ status: 404 });
      const site = await w.up(STUDENT, 'host-small', SITE('not-paused'));
      await expect(w.rentals.pause(STUDENT, site.id)).rejects.toMatchObject({ status: 404 });
    });

    it('ends and renews a paused machine like any other', async () => {
      const r = await w.up(STUDENT, 'playground-free', LINUX);
      await w.rentals.pause(STUDENT, r.id);
      await w.pass(6 * DAY + HOUR, 6 * HOUR);
      await w.rentals.renew(STUDENT, r.id, randomUUID());
      await w.pass(DAY, HOUR);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', periods_used: 2, pause_reason: 'member' });
      await w.pass(7 * DAY, 6 * HOUR);
      expect(await w.get(r.id)).toMatchObject({ state: 'stopped', paused_at: null });
    });
  });

  describe('load', () => {
    it('refuses paid orders while busy, on the server, and still gives free ones', async () => {
      says('hosting', { state: 'busy', used: 5, total: 20 });
      await expect(w.rent(STUDENT, 'host-small', SITE('paid-one'))).rejects.toMatchObject({ status: 409, code: 'busy' });
      await w.up(STUDENT, 'host-free', SITE('free-one'));
      expect(await w.balance(STUDENT.sub)).toBe(50);
    });

    it('works with a platform that does not say how full it is', async () => {
      const { BackendError } = await import('../src/backends/types.js');
      for (const status of [404, 503]) {
        w.backends.hosting.capacity = async () => { throw new BackendError(status, 'x', 'x'); };
        w.build();
        expect(await w.rentals.places.load('hosting')).toMatchObject({ state: 'normal', total: undefined });
      }
      await w.up(STUDENT, 'host-small', SITE('silent'));
    });

    it('keeps the last places for paid plans, and frees one when a machine is paused', async () => {
      await places('linux-instances', 3, 1);
      const a = await w.up(person(1), 'playground-free', LINUX);
      await w.up(person(2), 'playground-free', LINUX);
      await expect(w.rent(person(3), 'playground-free', LINUX)).rejects.toMatchObject({ code: 'full' });
      await w.up(person(4), 'playground-small', LINUX);
      await expect(w.rent(person(5), 'playground-small', LINUX)).rejects.toMatchObject({ code: 'full' });
      await w.rentals.pause(person(1), a.id);
      await w.up(person(5), 'playground-small', LINUX);
    });

    it('gives the last place to one of two who ask at the same moment', async () => {
      await places('linux-instances', 1);
      const both = await Promise.allSettled([w.rent(person(1), 'playground-small', LINUX), w.rent(person(2), 'playground-small', LINUX)]);
      expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    });
  });

  describe('queue', () => {
    const order = (app: string) => ({ ...SITE(app), src: 'git' });

    it('starts websites by itself in the order of arrival, and charges only then', async () => {
      await places('hosting', 1);
      const first = await w.up(person(1), 'host-small', SITE('first'));
      await w.rentals.joinQueue(person(2), 'host-medium', order('second'));
      await w.rentals.joinQueue(person(3), 'host-free', order('third'));
      await expect(w.rentals.joinQueue(person(2), 'host-small', order('again'))).rejects.toMatchObject({ code: 'already_queued' });
      expect(await w.rentals.advanceQueue()).toBe(0);
      expect(await w.balance(person(2).sub)).toBe(50);
      await w.rentals.stop(person(1), first.id);
      // Somebody new does not pass the people who wait.
      await expect(w.rent(person(4), 'host-small', SITE('late'))).rejects.toMatchObject({ code: 'full' });
      await w.rentals.advanceQueue();
      await w.drain(); w.jump(6); await w.drain();
      const [r] = await w.rentals.mine(person(2).sub);
      expect(r).toMatchObject({ state: 'active', label: 'second.apps.example.org' });
      expect(await w.balance(person(2).sub)).toBe(48);
      expect(await queue(person(2).sub)).toEqual([expect.objectContaining({ state: 'done', input: {} })]);
      expect((await queue(person(3).sub))[0].state).toBe('waiting');
    });

    it('tells a member why an order could not start, and goes on with the next', async () => {
      await places('hosting', 1);
      const first = await w.up(person(1), 'host-small', SITE('first'));
      await w.rentals.joinQueue(person(2), 'host-large', order('poor'));
      await w.rentals.joinQueue(person(3), 'host-small', order('next'));
      const hold = w.ledger.hold.bind(w.ledger);
      const { LedgerError } = await import('../src/ledger/client.js');
      w.ledger.hold = async (x) => { if (x.userId === person(2).sub) throw new LedgerError(409, 'insufficient_funds', 'no'); return hold(x); };
      await w.rentals.stop(person(1), first.id);
      await w.rentals.advanceQueue(); await w.rentals.advanceQueue();
      expect((await queue(person(2).sub))[0]).toMatchObject({ state: 'failed', message: expect.stringContaining('Not enough tokens') });
      expect((await w.rentals.mine(person(3).sub)).length).toBe(1);
    });

    it('offers a Linux place for 15 minutes, then to the next one', async () => {
      await places('linux-instances', 1);
      const a = await w.up(person(1), 'playground-small', LINUX);
      await w.rentals.joinQueue(person(2), 'playground-small', LINUX);
      await w.rentals.joinQueue(person(3), 'playground-free', LINUX);
      expect(Math.round((await w.rentals.expectedAt(0))!.getTime() / 1000 - w.clock.getTime() / 1000)).toBeCloseTo(20 * HOUR, -2);
      await w.rentals.pause(person(1), a.id);
      await w.rentals.advanceQueue();
      expect(await notices()).toEqual(['queue_turn']);
      const id = async (n: number) => (await w.rentals.places.entry(person(n).sub))[0]!.id;
      await expect(w.rentals.startTurn(person(3), await id(3))).rejects.toMatchObject({ code: 'not_your_turn' });
      await expect(w.rentals.startTurn(person(3), await id(2))).rejects.toMatchObject({ status: 404 });
      w.jump(15 * 60);
      await expect(w.rentals.startTurn(person(2), await id(2))).rejects.toMatchObject({ code: 'not_your_turn' });
      await w.rentals.advanceQueue();
      expect((await queue(person(2).sub))[0].state).toBe('missed');
      const turn = await id(3);
      expect(await w.rentals.startTurn(person(3), turn)).toBe(turn);
      expect(await w.rentals.startTurn(person(3), turn)).toBe(turn); // pressed twice
      expect((await w.rentals.mine(person(3).sub)).length).toBe(1);
    });

    it('lets a paused machine wait for a place, and leaves the queue on request', async () => {
      await places('linux-instances', 1);
      const a = await w.up(person(1), 'playground-small', LINUX);
      await w.rentals.pause(person(1), a.id);
      const b = await w.up(person(2), 'playground-small', LINUX);
      expect(await w.rentals.unpause(person(1), a.id)).toBe('queued');
      await w.rentals.pause(person(2), b.id);
      await w.rentals.advanceQueue();
      const e = (await w.rentals.places.entry(person(1).sub))[0]!;
      expect(await w.rentals.startTurn(person(1), e.id)).toBe(a.id);
      expect((await w.get(a.id)).paused_at).toBeNull();
      expect(await w.rentals.unpause(person(2), b.id)).toBe('queued');
      await w.rentals.places.leave(person(2).sub, (await w.rentals.places.entry(person(2).sub))[0]!.id);
      expect(await w.rentals.places.entry(person(2).sub)).toEqual([]);
    });

    it('stores no values of variables, and forgets a closed account', async () => {
      await places('hosting', 0);
      await expect(w.rentals.joinQueue(STUDENT, 'host-small', { ...order('secret'), env: 'KEY=hunter2' })).rejects.toMatchObject({ status: 400 });
      await w.rentals.joinQueue(STUDENT, 'host-small', { ...order('secret'), csrf: 'x', env: '' });
      expect((await queue(STUDENT.sub))[0].input).toEqual({ app: 'secret', git_url: SITE('x').git_url, src: 'git', kind: 'website' });
      await w.rentals.forgetUser(STUDENT.sub);
      expect(await queue(STUDENT.sub)).toEqual([]);
    });

    it('stands still while new rentals are paused', async () => {
      await places('hosting', 0);
      await w.rentals.joinQueue(STUDENT, 'host-small', order('waits'));
      await places('hosting', 5);
      await w.pool.query(`UPDATE controls SET paused = true WHERE scope = 'hosting'`);
      expect(await w.rentals.advanceQueue()).toBe(0);
      await w.pool.query(`UPDATE controls SET paused = false`);
      expect(await w.rentals.advanceQueue()).toBeGreaterThan(0);
    });
  });
});
