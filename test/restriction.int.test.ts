import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ADMIN, LINUX, SITE, STUDENT, World, url } from './helpers.js';

const suite = url ? describe : describe.skip;

suite('automatic restriction and blocked people', () => {
  const w = new World();
  beforeEach(async () => { await w.reset(50); w.build({}, false); });
  afterAll(() => w.close());

  it('auto-restricts a machine reported by the backend, keeps files, creates one automatic report, emits a notice, and refunds nothing', async () => {
    const r = await w.up(STUDENT, 'playground-small', LINUX);
    const balanceAfterRent = await w.balance(STUDENT.sub);
    const get = w.backends['linux-instances'].get.bind(w.backends['linux-instances']);
    const restricted = { kind: 'mining', since: w.clock.toISOString(), facts: { cpu_share: 0.96, window_hours: 6 } };
    w.backends['linux-instances'].get = async (id) => ({ ...(await get(id)), state: 'suspended', reason: 'restricted', restricted });
    await w.pass(120, 60);
    await w.pass(120, 60); // second check must NOT duplicate the report

    const after = await w.get(r.id);
    expect(after).toMatchObject({ state: 'stopped', admin_locked: true, stop_reason: 'restricted:mining', delete_after: null, restricted: { kind: 'mining' } });
    expect(after.message).toContain('Your machine was stopped because of mining. Files are kept. Contact the club.');
    expect(await w.balance(STUDENT.sub)).toBe(balanceAfterRent); // no tokens back

    const reports = (await w.pool.query<{ category: string }>(`SELECT category FROM abuse_reports WHERE rental_id = $1`, [r.id])).rows;
    expect(reports).toEqual([{ category: 'automatic' }]);
    const notices = (await w.pool.query<{ reason: string }>(`SELECT data->>'reason' AS reason FROM outbox WHERE data->>'rental_id' = $1 AND data->>'reason' = 'restricted'`, [r.id])).rows;
    expect(notices.length).toBe(1);

    // Allow again (unlock) clears admin_locked and restricted.
    w.backends['linux-instances'].get = get;
    await w.rentals.admin.unlock(ADMIN, r.id);
    expect(await w.get(r.id)).toMatchObject({ admin_locked: false, restricted: null });
  });

  it('blocks a person from renting hosting, Linux, and games until an admin lifts the block', async () => {
    await w.rentals.admin.blockPerson(ADMIN, STUDENT.sub, 'Repeated mining');
    await expect(w.rent(STUDENT, 'host-small', SITE('blocked-site'))).rejects.toMatchObject({ status: 403, code: 'person_blocked' });
    await expect(w.rent(STUDENT, 'playground-small', LINUX)).rejects.toMatchObject({ status: 403, code: 'person_blocked' });
    await expect(w.rentals.rent(STUDENT, 'host-small', { ...SITE('blocked-game'), kind: 'game' }, randomUUID())).rejects.toMatchObject({ status: 403, code: 'person_blocked' });
    expect((await w.rentals.admin.blockedPeople()).map((x) => x.owner_sub)).toEqual([STUDENT.sub]);

    await w.rentals.admin.unblockPerson(ADMIN, STUDENT.sub);
    expect(await w.rentals.admin.blockedPeople()).toEqual([]);
    const ok = await w.up(STUDENT, 'host-small', SITE('allowed-again'));
    expect(ok.state).toBe('active');
  });
});
