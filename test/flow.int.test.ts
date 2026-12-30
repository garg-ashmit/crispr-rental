/**
 * Integration tests against a real PostgreSQL with stub ledger, stub backends and a clock the test moves (dev/test-pg.sh).
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendError } from '../src/backends/types.js';
import { handleEvent, Poison } from '../src/events/consumer.js';
import { LedgerError } from '../src/ledger/client.js';
import { ADMIN, DAY, HOUR, LINUX, OTHER, SITE, STUDENT, TEACHER, World, url } from './helpers.js';

const schema = (name: string) => JSON.parse(readFileSync(new URL(`./schemas/${name}.schema.json`, import.meta.url), 'utf8')) as object;
const ajv = new Ajv2020({ strict: false });
addFormats.default(ajv);
ajv.addSchema(schema('envelope'));
const valid = ajv.compile(schema('rental.lifecycle_changed'));

const suite = url ? describe : describe.skip;

suite('rental core', () => {
  const w = new World();
  beforeEach(() => w.reset());
  afterAll(() => w.close());

  /** Every event so far, each checked against the schema all apps share. */
  const events = async () => {
    const { rows } = await w.pool.query(`SELECT id, type, version, occurred_at, data FROM outbox ORDER BY seq`);
    return rows.map((e) => {
      expect(valid({ ...e, occurred_at: e.occurred_at.toISOString(), producer: 'rental-service' }), JSON.stringify(valid.errors)).toBe(true);
      return e.data as { state: string; reason: string; delete_after?: string };
    });
  };

  describe('paying one period at a time', () => {
    it('walks through all states, charging each hour when it ends', async () => {
      const r = await w.rent(STUDENT, 'linux-small', { ...LINUX, periods: '2' });
      expect(r.state).toBe('requested');
      expect(await w.balance(STUDENT.sub)).toBe(9); // only the first hour is reserved
      await w.drain();
      expect((await w.get(r.id)).state).toBe('provisioning');
      w.jump(6);
      await w.drain();
      const active = await w.get(r.id);
      expect(active).toMatchObject({ state: 'active', periods_used: 1, periods_planned: 2 });
      expect(active.endpoints).toMatchObject([{ kind: 'ssh', user: 'student' }]);
      expect(active.active_until!.getTime()).toBe(w.clock.getTime() + HOUR * 1000);

      await w.pass(HOUR);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', periods_used: 2 });
      expect(await w.periods(r.id)).toEqual(['settled:1', 'held:null']);
      await w.pass(HOUR - 600);
      expect((await w.get(r.id)).state).toBe('expiring');
      await w.pass(600);
      expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'time_used_up', endpoints: null });
      expect((await w.backends['linux-instances'].get(r.id)).state).toBe('suspended'); // data kept
      expect(await w.calls(r.id)).toEqual(['hold:ok:1', 'settle:ok:1', 'hold:ok:1', 'settle:ok:1']);
      expect(await w.balance(STUDENT.sub)).toBe(8);

      const { rows } = await w.pool.query(`SELECT type, data FROM outbox ORDER BY seq`);
      expect(new Set(rows.map((x) => x.type))).toEqual(new Set(['rental.lifecycle_changed']));
      expect(rows.map((x) => x.data.state)).toEqual(['requested', 'provisioning', 'active', 'expiring', 'stopped']);
      expect(rows[0].data).toEqual({ rental_id: r.id, owner_sub: STUDENT.sub, backend: 'linux-instances', plan: 'linux-small', state: 'requested', reason: 'member_rented' });
    });

    it('charges only the used part when stopped early, and never the periods that did not begin', async () => {
      await w.reset(20);
      const r = await w.up(STUDENT, 'web-app-small', { ...SITE('early-stop'), periods: '5' }); // 3 units a day
      expect(await w.balance(STUDENT.sub)).toBe(17);
      await w.pass(7 * HOUR, 600);
      await w.rentals.stop(STUDENT, r.id);
      expect((await w.get(r.id)).state).toBe('stopped');
      expect(await w.periods(r.id)).toEqual(['settled:1']); // 7 of 24 hours: one of three units
      expect(await w.balance(STUDENT.sub)).toBe(19);
    });

    it('does not charge for time the platform says it was not running', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '3' });
      const real = w.backends['linux-instances'].usage;
      w.backends['linux-instances'].usage = async (since) => ({ until: (await real(since)).until, items: [] });
      await w.pass(HOUR);
      expect(await w.periods(r.id)).toEqual(['released:0', 'held:null']);
      expect(await w.balance(STUDENT.sub)).toBe(9); // only the hold of the second hour
    });

    it('uses the clock when the platform cannot report usage', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      w.backends['linux-instances'].usage = async () => { throw new BackendError(503, 'unavailable', 'down'); };
      await w.pass(HOUR);
      expect(await w.periods(r.id)).toEqual(['settled:1']);
      expect((await w.rentals.metering.status()).find((x) => x.backend === 'linux-instances')!.last_error).toBe('down');
    });

    it('settles a day before the ledger frees the hold', async () => {
      const r = await w.up(STUDENT, 'static-site', { ...SITE('one-day'), periods: '1' });
      await w.pass(DAY, 900);
      expect(await w.calls(r.id)).toEqual(['hold:ok:1', 'settle:ok:1']);
      expect((await w.get(r.id)).state).toBe('stopped');
    });

    it('catches up after an outage of this service, also when the hold ran out meanwhile', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '3' });
      w.jump(30 * HOUR);
      await w.rentals.metering.pass();
      await w.drain();
      expect((await w.get(r.id)).state).toBe('stopped');
      expect(await w.calls(r.id)).toEqual(['hold:ok:1', 'settle:hold_not_open:1', 'spend:ok:1', 'hold:ok:1', 'settle:ok:1', 'hold:ok:1', 'settle:ok:1']);
      expect(await w.balance(STUDENT.sub)).toBe(7);
    });

    it('sends the same quantity again when the ledger did not answer', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      const settle = w.ledger.settle;
      const seen: number[] = [];
      w.ledger.settle = async (_h, _k, q) => { seen.push(q); throw new LedgerError(503, 'unavailable', 'down'); };
      await w.pass(HOUR);
      expect((await w.get(r.id)).state).toBe('stopped');
      expect(await w.periods(r.id)).toEqual(['closing:1']);
      w.ledger.settle = settle;
      w.jump(2 * HOUR);
      await w.drain();
      expect(await w.periods(r.id)).toEqual(['settled:1']);
      expect(new Set(seen)).toEqual(new Set([1]));
      expect(await w.balance(STUDENT.sub)).toBe(9);
    });

    it('teachers rent for free: no ledger call at all', async () => {
      const r = await w.up(TEACHER, 'game-lobby', { game: 'campus-claim', name: 'Class demo' });
      expect(r).toMatchObject({ token_exempt: true, state: 'active' });
      await w.pass(HOUR);
      expect(await w.calls(r.id)).toEqual([]);
      expect(await w.periods(r.id)).toEqual(['free:1']);
    });

    it('treats exempt_role from the ledger as free', async () => {
      w.ledger.hold = async () => { throw new LedgerError(409, 'exempt_role'); };
      expect(await w.up(STUDENT, 'linux-small', LINUX)).toMatchObject({ token_exempt: true, state: 'active' });
    });
  });

  describe('running out of tokens', () => {
    it('warns, gives a grace time, then stops and keeps the data', async () => {
      await w.reset(1);
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '5' });
      await w.pass(HOUR - 600);
      expect((await w.get(r.id)).state).toBe('expiring');
      await w.pass(600 + 300);
      const grace = await w.get(r.id);
      expect(grace.state).toBe('expiring');
      expect(grace.grace_until!.getTime()).toBe(r.active_until!.getTime() + 900_000);
      expect((await w.backends['linux-instances'].get(r.id)).state).toBe('running');
      await w.pass(700);
      expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stop_reason: 'no_tokens' });
    });

    it('goes on without a gap when tokens arrive during the grace time', async () => {
      await w.reset(1);
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '2' });
      await w.pass(HOUR + 300);
      await w.pool.query(`INSERT INTO ledger_stub.entries (idempotency_key, user_id, reason, amount) VALUES ('gift', $1, 'upload_approved', 5)`, [STUDENT.sub]);
      await w.pass(120, 60);
      const back = await w.get(r.id);
      expect(back).toMatchObject({ state: 'active', grace_until: null, periods_used: 2 });
      expect(back.active_until!.getTime()).toBe(r.active_until!.getTime() + HOUR * 1000);
    });

    it('refuses to rent without enough tokens and creates nothing', async () => {
      await w.reset(2);
      await expect(w.rent(STUDENT, 'web-app-small', SITE('too-big'))).rejects.toMatchObject({ code: 'insufficient_funds', status: 409 });
      expect(await w.rentals.mine(STUDENT.sub)).toEqual([]);
      expect(await w.balance(STUDENT.sub)).toBe(2);
    });

    it('keeps running while the ledger is silent', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '9' });
      const hold = w.ledger.hold;
      w.ledger.hold = async () => { throw new LedgerError(503, 'unavailable', 'down'); };
      await w.pass(3 * HOUR);
      expect((await w.get(r.id)).state).toBe('active');
      w.ledger.hold = hold;
      await w.pass(300);
      expect((await w.get(r.id)).periods_used).toBe(4); // the hours in between are charged now
    });
  });

  describe('starting', () => {
    it('releases the hold when it cannot start, and lets the member try again', async () => {
      const f = await w.up(STUDENT, 'static-site', SITE('fail-site'));
      expect(f.state).toBe('failed');
      expect(await w.balance(STUDENT.sub)).toBe(10);
      expect(await w.periods(f.id)).toEqual(['released:0']);
      await w.pool.query(`UPDATE rentals SET spec = jsonb_set(spec, '{app}', '"good-site"') WHERE id = $1`, [f.id]);
      await w.rentals.resume(STUDENT, f.id, 1);
      await w.drain(); w.jump(6); await w.drain();
      expect((await w.get(f.id)).state).toBe('active');
      expect(await w.periods(f.id)).toEqual(['released:0', 'held:null']);
    });

    it('costs nothing when cancelled before it runs', async () => {
      const r = await w.rent(STUDENT, 'static-site', SITE('quick-stop'));
      await w.rentals.stop(STUDENT, r.id);
      expect((await w.get(r.id)).state).toBe('stopped');
      expect(await w.balance(STUDENT.sub)).toBe(10);
    });

    it('waits for a silent platform, then gives up', async () => {
      w.backends.hosting.put = async () => { throw new BackendError(503, 'unavailable', 'down'); };
      const r = await w.rent(STUDENT, 'static-site', SITE('no-answer'));
      await w.pass(600, 60);
      expect((await w.get(r.id)).state).toBe('requested');
      await w.pass(400, 60);
      expect(await w.get(r.id)).toMatchObject({ state: 'failed', stop_reason: 'provision_timeout' });
      expect(await w.balance(STUDENT.sub)).toBe(10);
    });

    it('does not blame the member when our own token is refused', async () => {
      w.backends.hosting.put = async () => { throw new BackendError(403, 'forbidden_client', 'no'); };
      const r = await w.rent(STUDENT, 'static-site', SITE('bad-token'));
      await w.drain();
      expect((await w.get(r.id)).state).toBe('requested');
    });

    it('rents once for a form sent twice, even at the same moment', async () => {
      const id = randomUUID();
      await Promise.all([1, 2, 3].map(() => w.rentals.rent(STUDENT, 'static-site', SITE('twice'), id)));
      expect((await w.rentals.mine(STUDENT.sub)).length).toBe(1);
      expect(await w.balance(STUDENT.sub)).toBe(9);
      await expect(w.rentals.rent(OTHER, 'static-site', SITE('other'), id)).rejects.toMatchObject({ status: 400 });
    });

    it('keeps the limits when many requests arrive at once', async () => {
      const all = await Promise.allSettled(['a-site', 'b-site', 'c-site', 'd-site', 'e-site'].map((a) => w.rent(STUDENT, 'static-site', SITE(a))));
      expect(all.filter((x) => x.status === 'fulfilled').length).toBe(3);
      expect(all.filter((x) => x.status === 'rejected').map((x) => (x as PromiseRejectedResult).reason.code)).toEqual(['limit_reached', 'limit_reached']);
      expect(await w.balance(STUDENT.sub)).toBe(7);
    });

    it('limits CPU and storage in total; stopped rentals still count for storage', async () => {
      w.build({ limits: { ...w.settings.limits, cpuMillicores: 1500, storageGib: 15 } });
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      await expect(w.rent(STUDENT, 'linux-small', LINUX)).rejects.toThrow(/CPUs/);
      await w.rentals.stop(STUDENT, r.id);
      await expect(w.rent(STUDENT, 'linux-small', LINUX)).rejects.toThrow(/GiB/);
      await w.rentals.remove(STUDENT, r.id);
      expect((await w.rent(STUDENT, 'linux-small', LINUX)).state).toBe('requested');
    });

    it('keeps a site name until the data is gone', async () => {
      const r = await w.up(STUDENT, 'static-site', SITE('my-name'));
      await w.rentals.stop(STUDENT, r.id);
      await expect(w.rent(OTHER, 'static-site', SITE('my-name'))).rejects.toMatchObject({ code: 'name_taken' });
      expect(await w.balance(OTHER.sub)).toBe(10);
      await w.rentals.remove(STUDENT, r.id);
      expect((await w.rent(OTHER, 'static-site', SITE('my-name'))).state).toBe('requested');
    });

    it('passes variables on without storing their values', async () => {
      const put = vi.spyOn(w.backends.hosting, 'put');
      const { rental, envLost } = await w.rentals.rent(STUDENT, 'web-app-small', { ...SITE('with-env'), env: 'TOKEN=s3cret-value\n# note\nNAME="x y"' }, randomUUID());
      expect(envLost).toBe(false);
      expect(put.mock.calls[0]![1].spec.env).toEqual({ TOKEN: 's3cret-value', NAME: 'x y' });
      expect(rental).toMatchObject({ state: 'provisioning', env_names: ['NAME', 'TOKEN'] });
      const dump = JSON.stringify([
        (await w.pool.query('SELECT * FROM rentals')).rows, (await w.pool.query('SELECT * FROM audit_log')).rows, (await w.pool.query('SELECT * FROM outbox')).rows,
        (await w.pool.query('SELECT * FROM backend_stub.rentals')).rows,
      ]);
      expect(dump).not.toContain('s3cret-value');
    });

    it('says so when the platform could not take the variables', async () => {
      const put = w.backends.hosting.put;
      w.backends.hosting.put = async () => { throw new BackendError(503, 'unavailable', 'down'); };
      const { rental, envLost } = await w.rentals.rent(STUDENT, 'web-app-small', { ...SITE('late-env'), env: 'A=1' }, randomUUID());
      expect(envLost).toBe(true);
      expect(rental).toMatchObject({ state: 'requested', env_names: [] });
      w.backends.hosting.put = put;
      w.jump(31);
      await w.drain();
      expect((await w.get(rental.id)).state).toBe('provisioning');
    });
  });

  describe('extending and starting again', () => {
    it('extends once per form, up to four hours for a lobby', async () => {
      const r = await w.up(STUDENT, 'game-lobby', { game: 'campus-claim', name: 'Lobby one' });
      const form = randomUUID();
      await w.rentals.extend(STUDENT, r.id, '2', form);
      await w.rentals.extend(STUDENT, r.id, '2', form);
      expect((await w.get(r.id)).periods_planned).toBe(3);
      expect(await w.balance(STUDENT.sub)).toBe(9); // charged later, when the hours begin
      await expect(w.rentals.extend(STUDENT, r.id, '2', randomUUID())).rejects.toMatchObject({ status: 400 });
      await w.pass(2 * HOUR);
      await expect(w.rentals.extend(STUDENT, r.id, '2', randomUUID())).rejects.toMatchObject({ status: 400 }); // the platform stops it after 4 hours
      await expect(w.rentals.extend(OTHER, r.id, '1', randomUUID())).rejects.toMatchObject({ status: 404 });
    });

    it('extends a site for as long as wanted, 30 days ahead at most', async () => {
      await w.reset(100);
      const r = await w.up(STUDENT, 'static-site', { ...SITE('long-life'), periods: '30' });
      await expect(w.rentals.extend(STUDENT, r.id, 1, randomUUID())).resolves.toBeUndefined(); // one day of the 30 already began
      await expect(w.rentals.extend(STUDENT, r.id, 1, randomUUID())).rejects.toMatchObject({ status: 400 });
    });

    it('takes back "ending soon" when extended', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      await w.pass(HOUR - 600);
      expect((await w.get(r.id)).state).toBe('expiring');
      await w.rentals.extend(STUDENT, r.id, 1, randomUUID());
      await w.drain();
      expect((await w.get(r.id)).state).toBe('active');
      await w.pass(900);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', periods_used: 2 });
    });

    it('starts a stopped rental again with its data', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      await w.pass(HOUR);
      expect((await w.get(r.id)).delete_after).not.toBeNull();
      const resume = vi.spyOn(w.backends['linux-instances'], 'resume');
      await w.rentals.resume(STUDENT, r.id, '2');
      await w.rentals.resume(STUDENT, r.id, '2'); // double click
      await w.drain();
      await w.pass(60, 10);
      expect(resume).toHaveBeenCalledTimes(1);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', periods_used: 2, periods_planned: 3, delete_after: null });
      await w.pass(2 * HOUR);
      expect(await w.balance(STUDENT.sub)).toBe(7);
    });
  });

  describe('keeping and deleting data', () => {
    it('says until when the data is kept, and reminds 3 days and 1 day before', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      await w.pass(HOUR);
      await w.pass(15 * DAY, HOUR, false);
      const after = (await events()).slice(-5);
      const until = new Date(r.active_until!.getTime() + 14 * DAY * 1000).toISOString();
      expect(after.map((e) => [e.state, e.reason, e.delete_after])).toEqual([
        ['expiring', 'time_running_out', undefined], ['stopped', 'time_used_up', until], ['expiring', 'data_deleted_soon', until], ['expiring', 'data_deleted_soon', until], ['deleted', 'kept_long_enough', undefined],
      ]);
    });

    it('sends one reminder after an outage, none after starting again, none for a rental that never ran', async () => {
      const a = await w.up(STUDENT, 'linux-small', LINUX);
      const b = await w.up(STUDENT, 'linux-small', LINUX);
      const c = await w.up(STUDENT, 'static-site', SITE('fail-early'));
      expect(c.state).toBe('failed');
      for (const x of [a, b]) await w.rentals.stop(STUDENT, x.id);
      await w.drain();
      await w.rentals.resume(STUDENT, b.id, 9);
      w.jump(13 * DAY + HOUR);
      await w.rentals.lifecycle.step(a.id);
      await w.rentals.lifecycle.step(a.id);
      await w.drain();
      expect((await events()).filter((e) => e.reason === 'data_deleted_soon').length).toBe(1);
    });

    it('deletes after 14 days, with a last export first', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      await w.pass(HOUR);
      await w.pass(13 * DAY, DAY, false);
      expect((await w.get(r.id)).state).toBe('stopped');
      await w.pass(DAY + HOUR, 1800, false);
      expect(await w.get(r.id)).toMatchObject({ state: 'deleted', spec: {}, claim_name: null });
      expect((await w.backends['linux-instances'].get(r.id)).state).toBe('deleted');
      const [x] = await w.rentals.exports.list(r.id);
      expect(x).toMatchObject({ state: 'ready', requested_by: 'system' });
      expect(await w.rentals.exports.link(STUDENT.sub, r.id, x!.id)).toMatch(/^http:\/\/s3\.test:3900\/exports\/dev\/linux-instances\/.*X-Amz-Expires=900/);
      await expect(w.rentals.exports.link(OTHER.sub, r.id, x!.id)).rejects.toMatchObject({ status: 404 });
      expect((await w.rentals.mine(STUDENT.sub)).length).toBe(1); // still there to download from
      w.jump(8 * DAY);
      await expect(w.rentals.exports.link(STUDENT.sub, r.id, x!.id)).rejects.toMatchObject({ status: 410 });
      expect(await w.rentals.mine(STUDENT.sub)).toEqual([]);
    });

    it('without file storage there are no exports: none is offered, and the delete does not wait for one', async () => {
      w.build({}, false);
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '1' });
      w.backends['linux-instances'].export = async () => { throw new Error('nobody should ask'); };
      await expect(w.rentals.startExport(STUDENT, r.id)).rejects.toMatchObject({ status: 404 });
      await w.pass(HOUR);
      await w.pass(14 * DAY + HOUR, DAY, false);
      expect((await w.get(r.id)).state).toBe('deleted');
      expect(await w.rentals.exports.list(r.id)).toEqual([]);
    });

    it('deletes a running rental at once when the member asks', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '5' });
      await w.pass(1200);
      await w.rentals.remove(STUDENT, r.id);
      expect((await w.get(r.id)).state).toBe('deleted');
      expect(await w.periods(r.id)).toEqual(['settled:1']);
      await expect(w.rentals.resume(STUDENT, r.id, 1)).rejects.toMatchObject({ status: 409 });
    });

    it('keeps trying to delete while the platform is down', async () => {
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      const del = w.backends['linux-instances'].delete;
      w.backends['linux-instances'].delete = async () => { throw new BackendError(503, 'unavailable', 'down'); };
      await w.rentals.remove(STUDENT, r.id);
      expect((await w.get(r.id)).state).toBe('stopped');
      w.backends['linux-instances'].delete = del;
      await w.pass(600);
      expect((await w.get(r.id)).state).toBe('deleted');
    });

    it('refuses an export location outside the rental', async () => {
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      w.backends['linux-instances'].exportStatus = async (_r, id) => ({ export_id: id, state: 'ready', message: '', bucket: 'exports', key: `dev/linux-instances/${randomUUID()}/x.tar.gz`, bytes: 1 });
      await w.rentals.startExport(STUDENT, r.id);
      await w.rentals.exports.poll();
      expect((await w.rentals.exports.list(r.id))[0]!.state).toBe('failed');
    });

    it('removes everything of a closed account, once per event', async () => {
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      const s = await w.rent(STUDENT, 'static-site', SITE('gone-soon'));
      const keep = await w.up(OTHER, 'linux-small', LINUX);
      let n = 0;
      const handlers = { 'user.deleted': async (d: Record<string, unknown>) => { n++; await w.rentals.forgetUser(String(d.user_id)); } };
      const event = Buffer.from(JSON.stringify({ id: randomUUID(), type: 'user.deleted', data: { user_id: STUDENT.sub } }));
      expect(await handleEvent(w.pool, handlers, event)).toBe('done');
      expect(await handleEvent(w.pool, handlers, event)).toBe('duplicate');
      expect(n).toBe(1);
      await w.drain();
      for (const id of [r.id, s.id]) expect(await w.get(id)).toMatchObject({ state: 'deleted', owner_email: null });
      expect((await events()).filter((e) => e.state === 'deleted').map((e) => e.reason)).toEqual(['account_closed', 'account_closed']);
      expect((await w.get(keep.id)).state).toBe('active');
      await expect(handleEvent(w.pool, handlers, Buffer.from('nope'))).rejects.toBeInstanceOf(Poison);
    });
  });

  describe('what the platform reports', () => {
    it('says in plain words that a lost machine cannot start again, and charges nothing', async () => {
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      await w.rentals.stop(STUDENT, r.id);
      const before = await w.balance(STUDENT.sub);
      const real = w.backends['linux-instances'];
      for (const [status, code] of [[409, 'no_machine'], [404, 'unknown_rental']] as const) { // linux-instances; the others
        w.backends['linux-instances'] = { ...real, resume: async () => { throw new BackendError(status, code, 'send PUT again'); } };
        w.build();
        await w.rentals.resume(STUDENT, r.id, 1);
        await w.drain();
        const now = await w.get(r.id);
        expect(now).toMatchObject({ state: 'failed', stop_reason: 'platform_lost', message: expect.stringContaining('rent a new one') });
        expect(now.message).not.toContain('PUT');
        expect(await w.balance(STUDENT.sub)).toBe(before);
      }
    });

    it('stops when the platform stopped it, fails when it is gone', async () => {
      const a = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '5' });
      const b = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '5' });
      await w.backends['linux-instances'].suspend(a.id);
      await w.pool.query('DELETE FROM backend_stub.runs WHERE rental_id = $1', [b.id]);
      await w.pool.query('DELETE FROM backend_stub.rentals WHERE rental_id = $1', [b.id]);
      await w.pass(120, 60);
      expect(await w.get(a.id)).toMatchObject({ state: 'stopped', stop_reason: 'platform_stopped' });
      expect(await w.get(b.id)).toMatchObject({ state: 'failed', stop_reason: 'platform_lost' });
    });

    it('never counts more seconds than the reported window has', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '5' });
      await w.rentals.metering.pass();
      const real = w.backends['linux-instances'].usage;
      w.backends['linux-instances'].usage = async (s) => ({ until: (await real(s)).until, items: [{ rental_id: r.id, seconds_running: 999_999 }, { rental_id: randomUUID(), seconds_running: 5 }] });
      w.jump(300);
      await w.rentals.metering.pass();
      expect((await w.get(r.id)).unbilled_seconds).toBe(300);
    });
  });

  describe('admin', () => {
    it('force stops and locks; unlock gives it back', async () => {
      const r = await w.up(STUDENT, 'static-site', SITE('abuse-one'));
      await expect(w.rentals.admin.stop(ADMIN, r.id, ' ')).rejects.toMatchObject({ status: 400 });
      await w.rentals.admin.stop(ADMIN, r.id, 'phishing report #12');
      expect(await w.get(r.id)).toMatchObject({ state: 'stopped', stopped_by: ADMIN.sub, stop_reason: 'admin: phishing report #12', admin_locked: true, delete_after: null });
      await expect(w.rentals.resume(STUDENT, r.id, 1)).rejects.toMatchObject({ code: 'locked' });
      await expect(w.rentals.remove(STUDENT, r.id)).rejects.toMatchObject({ code: 'locked' });
      await w.pass(20 * DAY, 5 * DAY, false);
      expect((await w.get(r.id)).state).toBe('stopped'); // evidence is not deleted by itself
      await w.rentals.admin.unlock(ADMIN, r.id);
      await w.rentals.resume(STUDENT, r.id, 1);
      expect((await w.get(r.id)).state).toBe('requested');
    });

    it('a kill switch survives a platform outage, and billing stops at once', async () => {
      const r = await w.up(STUDENT, 'static-site', { ...SITE('kill-me'), periods: '9' });
      const t = await w.rent(OTHER, 'static-site', SITE('kill-me-too'));
      const suspend = w.backends.hosting.suspend;
      w.backends.hosting.suspend = async () => { throw new BackendError(503, 'unavailable', 'down'); };
      expect(await w.rentals.admin.control(ADMIN, 'hosting', true, 'college request', true)).toBe(2);
      expect(await w.get(r.id)).toMatchObject({ state: 'active', message: expect.stringContaining('Stopping') });
      await w.pass(3 * DAY, DAY / 2, false);
      expect((await w.get(r.id)).periods_used).toBe(1);
      w.backends.hosting.suspend = suspend;
      await w.pass(60);
      for (const id of [r.id, t.id]) expect(await w.get(id)).toMatchObject({ state: 'stopped', admin_locked: true });
      await expect(w.rent(STUDENT, 'static-site', SITE('new-one'))).rejects.toMatchObject({ code: 'rentals_paused' });
      expect((await w.rent(STUDENT, 'linux-small', LINUX)).state).toBe('requested'); // the other platforms stay open
      await w.rentals.admin.control(ADMIN, 'hosting', false, '');
      expect((await w.rent(STUDENT, 'static-site', SITE('new-one'))).state).toBe('requested');
    });

    it('lets people on the list rent while it is paused for all others', async () => {
      const { admin } = w.rentals;
      await expect(admin.allowWhilePaused(ADMIN, 'linux-instances', STUDENT.sub)).rejects.toMatchObject({ code: 'not_paused' });
      await admin.control(ADMIN, 'linux-instances', true, 'being tested');
      await expect(admin.allowWhilePaused(ADMIN, 'linux-instances', 'aarav@example.test')).rejects.toMatchObject({ status: 400 });
      await expect(admin.allowWhilePaused(ADMIN, 'nothing', STUDENT.sub)).rejects.toMatchObject({ status: 400 });
      await admin.allowWhilePaused(ADMIN, 'linux-instances', ` ${STUDENT.sub.toUpperCase()}\r\n${STUDENT.sub}, ${TEACHER.sub}`);
      const r = await w.up(STUDENT, 'linux-small', LINUX);
      await w.rentals.stop(STUDENT, r.id);
      await w.rentals.resume(STUDENT, r.id, 1);
      await expect(w.rent(OTHER, 'linux-small', LINUX)).rejects.toMatchObject({ code: 'rentals_paused' });
      // Every pause has its own list, and the setting of the server has none.
      await admin.control(ADMIN, '*', true, 'power cut');
      await expect(w.rent(STUDENT, 'linux-small', LINUX)).rejects.toMatchObject({ code: 'rentals_paused', detail: 'power cut' });
      await admin.control(ADMIN, '*', false, '');
      w.build({ rentalsPaused: true });
      await expect(w.rent(STUDENT, 'linux-small', LINUX)).rejects.toMatchObject({ code: 'rentals_paused' });
      w.build();
      await w.rentals.admin.allowWhilePaused(ADMIN, 'linux-instances', STUDENT.sub);
      expect((await w.rentals.admin.auditLog()).filter((a) => a.action === 'pause_allow').map((a) => a.detail)).toEqual([
        { scope: 'linux-instances', added: [], removed: [TEACHER.sub] }, { scope: 'linux-instances', added: [STUDENT.sub, TEACHER.sub], removed: [] }]);
      await w.rentals.forgetUser(STUDENT.sub);
      const list = async () => (await w.rentals.admin.controls()).find((c) => c.scope === 'linux-instances')!.allowed_subs;
      expect(await list()).toEqual([]);
      // Opened and paused again: nobody is left on it.
      await w.rentals.admin.allowWhilePaused(ADMIN, 'linux-instances', OTHER.sub);
      await w.rentals.admin.control(ADMIN, 'linux-instances', false, '');
      await w.rentals.admin.control(ADMIN, 'linux-instances', true, 'again');
      expect(await list()).toEqual([]);
    });

    it('stops everything of one member', async () => {
      const a = await w.up(STUDENT, 'linux-small', LINUX);
      const o = await w.up(OTHER, 'linux-small', LINUX);
      expect(await w.rentals.admin.stopUser(ADMIN, STUDENT.sub, 'review')).toBe(1);
      expect((await w.get(a.id)).state).toBe('stopped');
      expect((await w.get(o.id)).state).toBe('active');
      await expect(w.pool.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    });

    it('links an abuse report to its rental and can stop it', async () => {
      const r = await w.up(STUDENT, 'static-site', SITE('bad-site'));
      const report = (target: string) => w.rentals.admin.report(OTHER, { target, category: 'phishing', detail: 'It asks for my college password.' });
      await report('https://bad-site.apps.example.org/login?x=1');
      await report('https://elsewhere.example');
      const open = await w.rentals.admin.reports();
      expect(open.map((x) => x.rental_id)).toEqual(expect.arrayContaining([r.id, null]));
      await w.rentals.admin.handleReport(ADMIN, open.find((x) => x.rental_id)!.id, { dismiss: false, stop: true, note: 'confirmed' });
      expect(await w.get(r.id)).toMatchObject({ state: 'stopped', admin_locked: true });
      expect((await w.rentals.admin.reports()).length).toBe(1);
      for (let i = 0; i < 3; i++) await report('spam target');
      await expect(report('one more')).rejects.toMatchObject({ status: 429 });
    });

    it('changes a plan for new rentals only', async () => {
      const r = await w.up(STUDENT, 'linux-small', { ...LINUX, periods: '2' });
      const p = (await w.rentals.admin.allPlans()).find((x) => x.slug === 'linux-small')!;
      const form = { ...p, ...p.resources, active: 'on' };
      await w.rentals.admin.editPlan(ADMIN, 'linux-small', { ...form, units_per_period: '3', display_tokens_per_period: '3' });
      try {
        await w.pass(HOUR + 300);
        expect(await w.calls(r.id)).toEqual(['hold:ok:1', 'settle:ok:1', 'hold:ok:1']);
        const n = await w.rent(OTHER, 'linux-small', LINUX);
        expect(await w.calls(n.id)).toEqual(['hold:ok:3']);
      } finally {
        await w.rentals.admin.editPlan(ADMIN, 'linux-small', form);
      }
    });
  });

  it('two engines at once do every step once', async () => {
    const ids: string[] = [];
    for (const u of [STUDENT, OTHER]) for (const n of ['1', '2']) ids.push((await w.rent(u, 'linux-small', { ...LINUX, periods: n })).id);
    const both = async () => { for (let i = 0; i < 20; i++) await Promise.all([w.rentals.lifecycle.tick(), w.rentals.lifecycle.tick(), w.rentals.billing.settleDue(), w.rentals.metering.pass()]); };
    await both();
    for (let i = 0; i < 30; i++) { w.jump(300); await both(); }
    for (const id of ids) expect((await w.get(id)).state).toBe('stopped');
    expect(await w.balance(STUDENT.sub)).toBe(7);
    expect(await w.balance(OTHER.sub)).toBe(7);
  }, 60_000);
});
