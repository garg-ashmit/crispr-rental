import { tx } from '../db.js';
import { BACKENDS, type BackendName } from '../config.js';
import type { Hours } from './hours.js';
import { type Core, DAY_MS, LIVE_STATES, UUID } from './types.js';

/**
 * Collects usage. The backend's "until" of one answer is "since" of the next question, stored in the same transaction as the records,
 * so nothing is missed or counted twice, whatever our own clock says.
 */
export class Metering {
  constructor(private k: Core, private hours: Hours) {}

  async pass(): Promise<void> {
    for (const b of BACKENDS) {
      if (this.k.backends[b].mode === 'off') continue;
      try {
        await this.collect(b);
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        this.k.log.warn({ backend: b, err: message }, 'usage not collected');
        await this.k.pool.query('UPDATE usage_cursors SET last_error = $2, updated_at = $3 WHERE backend = $1', [b, message, this.k.now()]).catch(() => undefined);
      }
    }
    await this.k.pool.query('DELETE FROM usage_records WHERE created_at < $1', [new Date(this.k.now().getTime() - this.k.s.usageKeepDays * DAY_MS)]);
  }

  async collect(backend: BackendName): Promise<number> {
    const { pool, lockPool, backends, now } = this.k;
    await pool.query('INSERT INTO usage_cursors (backend, until, created_at, updated_at) VALUES ($1, $2, $2, $2) ON CONFLICT DO NOTHING', [backend, now()]);
    return tx(lockPool, async (c) => {
      const cur = (await c.query<{ until: Date }>('SELECT until FROM usage_cursors WHERE backend = $1 FOR UPDATE SKIP LOCKED', [backend])).rows[0];
      if (!cur) return 0; // another copy is at it
      const u = await backends[backend].usage(cur.until);
      if (u.until <= cur.until) return 0;
      let n = 0;
      // Sorted, so that two transactions never lock the same rentals in a different order.
      for (const i of u.items.filter((x) => UUID.test(x.rental_id)).sort((a, b) => a.rental_id.localeCompare(b.rental_id))) {
        const { rental_id, seconds_running, ...record } = i;
        const added = await c.query(
          `INSERT INTO usage_records (rental_id, period_start, period_end, seconds_running, record, created_at, updated_at)
           SELECT $1, $2, $3, $4, $5, $6, $6 WHERE EXISTS (SELECT 1 FROM rentals WHERE id = $1 AND backend = $7) ON CONFLICT DO NOTHING`,
          [rental_id, cur.until, u.until, seconds_running, record, now(), backend]);
        if (!added.rowCount) continue;
        n++;
        // More than the window is long cannot be true: a faulty backend must not make students pay.
        const seconds = Math.min(seconds_running, Math.ceil((u.until.getTime() - cur.until.getTime()) / 1000));
        await c.query('UPDATE rentals SET unbilled_seconds = unbilled_seconds + $2 WHERE id = $1 AND state = ANY($3)', [rental_id, seconds, LIVE_STATES]);
        const limited = (await c.query<{ id: string; owner_sub: string; price_per_period: number }>('SELECT id, owner_sub, price_per_period FROM rentals WHERE id = $1 AND weekly_hours IS NOT NULL', [rental_id])).rows[0];
        if (limited) await this.hours.add(c, limited, cur.until, u.until, seconds);
      }
      await c.query('UPDATE usage_cursors SET until = $2, last_ok_at = $3, last_error = NULL, updated_at = $3 WHERE backend = $1', [backend, u.until, now()]);
      return n;
    });
  }

  async status(): Promise<{ backend: string; until: Date; last_ok_at: Date | null; last_error: string | null }[]> {
    return (await this.k.pool.query('SELECT backend, until, last_ok_at, last_error FROM usage_cursors ORDER BY backend')).rows;
  }
}
