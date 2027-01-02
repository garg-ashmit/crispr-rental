import type { Q } from '../db.js';
import { tx } from '../db.js';
import { LedgerError } from '../ledger/client.js';
import { type BillingPeriod, type Core, type Rental, periodSeconds } from './types.js';

/** The backends sample every 5 minutes and we ask every 5 minutes, so the newest seconds are always missing. */
export const USAGE_LAG_SECONDS = 900;
/** The ledger frees a hold after 24 hours. Settle a little earlier. */
const HOLD_MARGIN_MS = 30 * 60_000;

/**
 * Units to charge for one period. Pure.
 * elapsed: seconds between the start of the period and its end. unbilled: seconds the platform reported and nothing used up yet, or
 * undefined when there is no recent report (then the clock counts). whole: the period ran to its end.
 */
export function billable(o: { units: number; periodSeconds: number; elapsed: number; unbilled: number | undefined; whole: boolean }): { quantity: number; seconds: number } {
  const elapsed = Math.max(0, Math.min(o.elapsed, o.periodSeconds));
  const seconds = Math.round(o.unbilled === undefined ? elapsed : Math.min(o.unbilled, elapsed));
  // The platform says it never ran, for long enough to be sure: free.
  if (o.unbilled !== undefined && seconds === 0 && elapsed >= USAGE_LAG_SECONDS) return { quantity: 0, seconds: 0 };
  if (o.whole && seconds >= 0.9 * elapsed) return { quantity: o.units, seconds };
  return { quantity: Math.min(o.units, Math.max(1, Math.ceil((o.units * seconds) / o.periodSeconds - 1e-9))), seconds };
}

/**
 * Tokens, one period at a time: hold before it starts, settle by what was used when it ends. Closing a period only fixes the quantity;
 * telling the ledger is a separate step that is repeated until it answers. So the quantity sent under one idempotency key never changes.
 */
export class Billing {
  constructor(private k: Core) {}

  private async call<T extends { amount?: number } | void>(
    op: 'hold' | 'settle' | 'release' | 'spend', r: { id: string; owner_sub: string; ledger_reason: string }, quantity: number, key: string, fn: () => Promise<T>,
  ): Promise<T> {
    const { pool, ledger, ledgerCalls } = this.k;
    const record = async (outcome: string, amount: number | null) => {
      ledgerCalls.inc({ op, outcome, mode: ledger.mode });
      await pool.query(
        'INSERT INTO ledger_calls (rental_id, owner_sub, op, reason, quantity, idempotency_key, mode, outcome, amount) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [r.id, r.owner_sub, op, r.ledger_reason, quantity, key, ledger.mode, outcome, amount]);
    };
    let out: T;
    try {
      out = await fn();
    } catch (e) {
      await record(e instanceof LedgerError ? e.code : 'error', null).catch(() => undefined);
      throw e;
    }
    await record('ok', (out as { amount?: number } | undefined)?.amount ?? null);
    return out;
  }

  /** The newest period of a rental. */
  async current(c: Q, rentalId: string): Promise<BillingPeriod | undefined> {
    return (await c.query<BillingPeriod>('SELECT * FROM billing_periods WHERE rental_id = $1 ORDER BY n DESC LIMIT 1', [rentalId])).rows[0];
  }

  /**
   * Reserves the tokens of the next period. Returns what to store once the rental row exists; `free` when the member turns out to be
   * outside the token system (exempt_role is a final answer, not an error).
   */
  async hold(r: Pick<Rental, 'id' | 'owner_sub' | 'ledger_reason' | 'units_per_period' | 'token_exempt' | 'period' | 'plan_name'>, n: number): Promise<{ n: number; units: number; holdId: string | null; expiresAt: Date | null; free: boolean }> {
    const units = r.units_per_period;
    if (r.token_exempt || units === 0) return { n, units, holdId: null, expiresAt: null, free: true };
    const key = `rental:${r.id}:p${n}:hold`;
    try {
      const h = await this.call('hold', r, units, key, () => this.k.ledger.hold({
        userId: r.owner_sub, reason: r.ledger_reason, quantity: units, reference: `rental:${r.id}`, idempotencyKey: key, message: `${r.plan_name}, one ${r.period}`,
      }));
      return { n, units, holdId: h.holdId, expiresAt: h.expiresAt, free: false };
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'exempt_role') return { n, units, holdId: null, expiresAt: null, free: true };
      throw e;
    }
  }

  async store(c: Q, rentalId: string, h: Awaited<ReturnType<Billing['hold']>>, startsAt?: Date, endsAt?: Date): Promise<void> {
    await c.query(
      `INSERT INTO billing_periods (rental_id, n, units, state, hold_id, hold_expires_at, started_at, ends_at, next_attempt_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$9)`,
      [rentalId, h.n, h.units, h.free ? 'free' : 'held', h.holdId, h.expiresAt, startsAt ?? null, endsAt ?? null, this.k.now()]);
  }

  /** Something outside the period row failed after the hold: give the tokens back at once instead of after 24 hours. */
  async abandon(r: Pick<Rental, 'id' | 'owner_sub' | 'ledger_reason'>, h: Awaited<ReturnType<Billing['hold']>>): Promise<void> {
    if (!h.holdId) return;
    const key = `rental:${r.id}:p${h.n}:release`;
    await this.call('release', r, h.units, key, () => this.k.ledger.release(h.holdId!, key)).catch(() => undefined);
  }

  /** Hold, settle or release a one-off plan upgrade charge (recorded in ledger_calls under its own idempotency key prefix). */
  async holdExtra(r: Pick<Rental, 'id' | 'owner_sub' | 'ledger_reason'>, units: number, keyPrefix: string, message: string): Promise<{ holdId: string | null; free: boolean }> {
    if (units <= 0) return { holdId: null, free: true };
    const key = `${keyPrefix}:hold`;
    try {
      const h = await this.call('hold', r, units, key, () => this.k.ledger.hold({
        userId: r.owner_sub, reason: r.ledger_reason, quantity: units, reference: `rental:${r.id}`, idempotencyKey: key, message,
      }));
      return { holdId: h.holdId, free: false };
    } catch (e) {
      if (e instanceof LedgerError && e.code === 'exempt_role') return { holdId: null, free: true };
      throw e;
    }
  }

  async settleExtra(r: Pick<Rental, 'id' | 'owner_sub' | 'ledger_reason'>, holdId: string, units: number, keyPrefix: string): Promise<void> {
    const key = `${keyPrefix}:settle`;
    await this.call('settle', r, units, key, () => this.k.ledger.settle(holdId, key, units));
  }

  async releaseExtra(r: Pick<Rental, 'id' | 'owner_sub' | 'ledger_reason'>, holdId: string | null, units: number, keyPrefix: string): Promise<void> {
    if (!holdId) return;
    const key = `${keyPrefix}:release`;
    await this.call('release', r, units, key, () => this.k.ledger.release(holdId, key)).catch(() => undefined);
  }

  async start(c: Q, r: Rental, p: BillingPeriod, at: Date): Promise<Date> {
    const ends = new Date(at.getTime() + periodSeconds(r) * 1000);
    await c.query('UPDATE billing_periods SET started_at = $2, ends_at = $3, updated_at = $4 WHERE id = $1', [p.id, at, ends, this.k.now()]);
    return ends;
  }

  /** A week is paid when it begins, whatever is used of it: the period is closed at once with its whole price. */
  async payNow(c: Q, p: Pick<BillingPeriod, 'id'>): Promise<void> {
    const now = this.k.now();
    await c.query(
      `UPDATE billing_periods SET state = CASE WHEN state = 'held' THEN 'closing' ELSE state END, quantity = units, closed_at = $2, next_attempt_at = $2, updated_at = $2
        WHERE id = $1 AND closed_at IS NULL`, [p.id, now]);
  }

  isOpen(p: BillingPeriod | undefined): p is BillingPeriod {
    return !!p && !p.closed_at && (p.state === 'held' || p.state === 'free');
  }

  /** When an open, running period has to be settled: at its end, or before the ledger frees the hold. */
  settleAt(p: BillingPeriod): Date {
    const end = p.ends_at!.getTime();
    return new Date(p.hold_expires_at ? Math.min(end, p.hold_expires_at.getTime() - HOLD_MARGIN_MS) : end);
  }

  /** Seconds the platform reported for this rental; undefined when its last report is too old to trust. */
  private async reported(c: Q, r: Rental, end: Date): Promise<number | undefined> {
    const { rows } = await c.query<{ until: Date }>('SELECT until FROM usage_cursors WHERE backend = $1 AND last_ok_at IS NOT NULL', [r.backend]);
    return rows[0] && rows[0].until.getTime() >= end.getTime() - USAGE_LAG_SECONDS * 1000 ? r.unbilled_seconds : undefined;
  }

  /** Fixes what an open period costs. A period that never started costs nothing. */
  async close(c: Q, r: Rental, p: BillingPeriod, end: Date): Promise<void> {
    if (!this.isOpen(p)) return;
    let quantity = 0;
    let seconds = 0;
    if (p.started_at && p.ends_at) {
      const whole = end >= this.settleAt(p);
      const until = end < p.ends_at ? end : p.ends_at;
      ({ quantity, seconds } = billable({
        units: p.units, periodSeconds: periodSeconds(r), elapsed: (until.getTime() - p.started_at.getTime()) / 1000,
        unbilled: await this.reported(c, r, until), whole,
      }));
      r.unbilled_seconds = Math.max(0, r.unbilled_seconds - seconds);
      await c.query('UPDATE rentals SET unbilled_seconds = $2 WHERE id = $1', [r.id, r.unbilled_seconds]);
    }
    const now = this.k.now();
    await c.query(
      `UPDATE billing_periods SET state = CASE WHEN state = 'held' THEN 'closing' ELSE state END, quantity = $2, seconds_billed = $3, closed_at = $4,
              next_attempt_at = $4, updated_at = $4 WHERE id = $1`, [p.id, quantity, seconds, now]);
    p.closed_at = now;
    p.quantity = quantity;
  }

  /** Tells the ledger about closed periods, of one rental or of all. Returns how many are done. Safe with many replicas. */
  async settleDue(rentalId?: string, limit = 50): Promise<number> {
    const { rows } = await this.k.pool.query<{ id: string }>(
      `SELECT id FROM billing_periods WHERE state = 'closing' AND next_attempt_at <= $1 AND ($2::uuid IS NULL OR rental_id = $2) ORDER BY next_attempt_at LIMIT $3`,
      [this.k.now(), rentalId ?? null, limit]);
    let n = 0;
    for (const { id } of rows) if (await this.settleOne(id)) n++;
    return n;
  }

  private settleOne(id: string): Promise<boolean> {
    return tx(this.k.lockPool, async (c) => {
      const p = (await c.query<BillingPeriod & { owner_sub: string; ledger_reason: string }>(
        `SELECT b.*, r.owner_sub, coalesce(r.ledger_reason, pl.ledger_reason) AS ledger_reason
           FROM billing_periods b JOIN rentals r ON r.id = b.rental_id JOIN plans pl ON pl.id = r.plan_id
          WHERE b.id = $1 AND b.state = 'closing' FOR UPDATE OF b SKIP LOCKED`, [id])).rows[0];
      if (!p) return false;
      const finish = async (state: BillingPeriod['state'], error: string | null = null) => {
        await c.query('UPDATE billing_periods SET state = $2, last_error = $3, updated_at = $4 WHERE id = $1', [p.id, state, error, this.k.now()]);
        return true;
      };
      const r = { id: p.rental_id, owner_sub: p.owner_sub, ledger_reason: p.ledger_reason };
      const key = `rental:${p.rental_id}:p${p.n}`;
      const q = p.quantity!;
      try {
        if (q === 0) {
          await this.call('release', r, p.units, `${key}:release`, () => this.k.ledger.release(p.hold_id!, `${key}:release`))
            // Nothing left to release is just as good.
            .catch((e: unknown) => { if (!(e instanceof LedgerError && e.holdLost)) throw e; });
          return await finish('released');
        }
        try {
          await this.call('settle', r, q, `${key}:settle`, () => this.k.ledger.settle(p.hold_id!, `${key}:settle`, q));
          return await finish('settled');
        } catch (e) {
          if (!(e instanceof LedgerError && e.holdLost)) throw e;
        }
        // The hold ran out (a long outage). The time was used, so charge it directly.
        await this.call('spend', r, q, `${key}:late`, () => this.k.ledger.spend({
          userId: r.owner_sub, reason: r.ledger_reason, quantity: q, reference: `rental:${r.id}`, idempotencyKey: `${key}:late`, message: 'Late charge for a finished period',
        }));
        return await finish('settled');
      } catch (e) {
        const err = e as Error;
        if (e instanceof LedgerError && e.terminal) {
          this.k.log.error({ rental_id: r.id, period: p.n, quantity: q, code: e.code }, 'period written off: the ledger refused it for good');
          return finish('written_off', e.code);
        }
        const wait = Math.min(3600, 15 * 2 ** Math.min(p.attempts, 10));
        await c.query('UPDATE billing_periods SET attempts = attempts + 1, next_attempt_at = $2, last_error = $3, updated_at = $4 WHERE id = $1',
          [p.id, new Date(this.k.now().getTime() + wait * 1000), err.message.slice(0, 500), this.k.now()]);
        this.k.log.warn({ rental_id: r.id, period: p.n, err: err.message }, 'settling failed, will retry');
        return false;
      }
    });
  }
}
