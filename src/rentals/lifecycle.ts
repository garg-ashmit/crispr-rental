import type pg from 'pg';
import { type BackendRental, BackendError, type UpdateInfo } from '../backends/types.js';
import { tx } from '../db.js';
import { LedgerError } from '../ledger/client.js';
import type { Billing } from './billing.js';
import { emitDeletionReminder, emitLifecycle, emitNotice, setState } from './events.js';
import type { Hours } from './hours.js';
import { EXPORT_DAYS, type Exports } from './exports.js';
import { type BillingPeriod, type Core, type Rental, DAY_MS, LIVE_STATES, NEVER, audit, lockRental, periodSeconds, updateRental } from './types.js';

const POLL_MS = 60_000;
const RETRY_MS = 30_000;
/** If the ledger stays silent, rentals run on for this long before they stop. */
const LEDGER_PATIENCE_MS = DAY_MS;

/** Reminders before the data is deleted, in days. */
const REMIND_DAYS = [3, 1];

/** Minutes of running time left when the member is told. */
const HOUR_NOTICES = [60, 10];
const PAUSED: Record<NonNullable<Rental['pause_reason']>, string> = {
  member: 'Paused. Files are preserved.', hours: 'The running hours of this week are used. New hours are available on Monday. Files are preserved.', idle: 'Paused after a time without activity. Files are preserved.',
};
/** Machines by the week can be paused; everything else runs or is stopped. */
export const pausable = (r: Rental): boolean => r.kind === 'linux' && r.period === 'week';

/** A week is announced as ending on its last day, and an empty balance gets a few hours, not days. */
const LAST_DAY_S = 86_400, WEEK_GRACE_S = 6 * 3600;
const part = (r: Rental, fraction: number, weekMax: number): number => (r.period === 'week' ? Math.min(fraction * periodSeconds(r), weekMax) : fraction * periodSeconds(r));
/** From here on the last part of a period runs: the warning is sent, and a week can be renewed. */
export const lastPart = (r: Rental, ends: Date, fraction: number): Date => new Date(ends.getTime() - part(r, fraction, LAST_DAY_S) * 1000);

const refused = (e: unknown): e is BackendError => e instanceof BackendError && e.terminal;
const isGone = (e: unknown): boolean => e instanceof BackendError && e.status === 404;
const earliest = (...t: (Date | undefined)[]): Date => new Date(Math.min(...t.filter((x) => x !== undefined).map((x) => x.getTime())));

/**
 * The lifecycle engine. Every replica runs it; a rental is handled under its row lock (SKIP LOCKED), one small step at a time, and every
 * ledger and backend call can be repeated safely, so a crash at any point is repaired by the next pass.
 *
 *   requested -> provisioning -> active <-> expiring -> stopped -> deleted          failed: could not start; member can try again
 */
export class Lifecycle {
  constructor(private k: Core, private billing: Billing, private exports: Exports, private hours: Hours) {}

  private later(ms: number): Date {
    return new Date(this.k.now().getTime() + ms);
  }

  /** One pass over everything that is due. Returns how many rentals moved. */
  async tick(limit = 25): Promise<number> {
    const { rows } = await this.k.pool.query<{ id: string }>(
      `SELECT id FROM rentals WHERE state <> 'deleted' AND next_check_at <= $1 ORDER BY next_check_at LIMIT $2`, [this.k.now(), limit]);
    let n = 0;
    for (const { id } of rows) {
      try {
        if (await this.step(id)) n++;
      } catch (e) {
        this.k.log.warn({ rental_id: id, err: (e as Error).message }, 'lifecycle step failed');
        // One broken rental must not be retried in a tight loop in front of all others.
        await this.k.pool.query('UPDATE rentals SET next_check_at = $2 WHERE id = $1 AND next_check_at <= $3', [id, this.later(RETRY_MS), this.k.now()]).catch(() => undefined);
      }
    }
    return n;
  }

  /** Advances one rental. false: someone else is working on it. */
  async step(id: string): Promise<boolean> {
    const done = await tx(this.k.lockPool, async (c) => {
      const r = await lockRental(c, id, true);
      if (!r) return false;
      if (LIVE_STATES.includes(r.state) && r.stop_requested_at) await this.stopRequested(c, r);
      else if (r.state === 'requested') await this.create(c, r);
      else if (r.state === 'provisioning') await this.provision(c, r);
      else if (r.state === 'active' || r.state === 'expiring') await this.run(c, r);
      else if (r.state === 'stopped' || r.state === 'failed') await this.idle(c, r);
      return true;
    });
    if (done) await this.billing.settleDue(id);
    return done;
  }

  // ------------------------------------------------------------------------------------------------------------------ starting
  /** Creates or resumes at the backend. env is only there while the member's own request is running; it is never stored. */
  async create(c: pg.PoolClient, r: Rental, env?: Record<string, string>): Promise<boolean> {
    const backend = this.k.backends[r.backend];
    try {
      let b: BackendRental;
      if (r.pending_op === 'resume') b = await backend.resume(r.id);
      else {
        const { spec } = r;
        b = await backend.put(r.id, { owner_sub: r.owner_sub, plan: r.resources, spec: env ? { ...spec, env } : spec, ...(r.restore_from ? { restore_from: r.restore_from } : {}) });
        // A PUT keeps a suspended rental suspended (a retry after a failure).
        if (b.state === 'suspended') b = await backend.resume(r.id);
      }
      await setState(this.k, c, r, 'provisioning', 'backend_accepted', { backend_state: b.state, message: b.message, next_check_at: this.later(2000) });
      return true;
    } catch (e) {
      // Never a new, empty machine in its place: the member would find the data gone without a word.
      if (r.pending_op === 'resume' && (isGone(e) || (e instanceof BackendError && e.code === 'no_machine'))) {
        await this.fail(c, r, 'platform_lost', 'It no longer exists on the server, so it cannot start again. Delete it and rent a new one. You were not charged.');
      } else await this.notReady(c, r, e);
      return false;
    }
  }

  private async notReady(c: pg.PoolClient, r: Rental, e: unknown): Promise<void> {
    if (refused(e)) return this.fail(c, r, 'backend_refused', `The platform refused this: ${e.message}`);
    if (this.timedOut(r)) return this.fail(c, r, 'provision_timeout', 'Getting it ready took too long. You were not charged.');
    this.k.log.warn({ rental_id: r.id, backend: r.backend, err: (e as Error).message }, 'backend not available');
    await updateRental(this.k, c, r.id, { message: 'Waiting for the platform to answer. We keep trying.', next_check_at: this.later(RETRY_MS) });
  }

  private timedOut(r: Rental): boolean {
    return this.k.now().getTime() - (r.provision_started_at ?? r.created_at).getTime() > this.k.s.provisionTimeoutSeconds * 1000;
  }

  private async provision(c: pg.PoolClient, r: Rental): Promise<void> {
    let b: BackendRental;
    try { b = await this.k.backends[r.backend].get(r.id); } catch (e) { return this.notReady(c, r, e); }
    const now = this.k.now();
    if (b.state === 'running') {
      const p = await this.billing.current(c, r.id);
      if (!p || !this.billing.isOpen(p)) return this.fail(c, r, 'no_period', 'Something went wrong with the tokens. You were not charged.');
      const ends = await this.billing.start(c, r, p, now);
      if (r.period === 'week') await this.billing.payNow(c, p);
      await audit(this.k, c, 'system', 'started', r.id);
      return setState(this.k, c, r, 'active', 'backend_running', {
        backend_state: b.state, endpoints: b.endpoints, message: b.message, update_info: b.update ?? null, active_until: ends, started_at: r.started_at ?? now, running_since: now, paused_at: null, pause_reason: null, periods_used: r.periods_used + 1,
        run_first_period: r.periods_used, unbilled_seconds: 0, grace_until: null, backend_failed_at: null, backend_checked_at: now, next_check_at: now,
      });
    }
    if (b.state === 'failed' || b.state === 'deleted') return this.fail(c, r, 'backend_failed', b.message || 'It could not be started.');
    if (b.state === 'suspended') return this.fail(c, r, 'backend_suspended', b.message || 'The platform stopped it before it was ready.');
    if (this.timedOut(r)) return this.fail(c, r, 'provision_timeout', 'Getting it ready took too long. You were not charged.');
    await updateRental(this.k, c, r.id, { backend_state: b.state, message: b.message, update_info: b.update ?? null, next_check_at: this.later(3000) });
  }

  /** Could not start, or was lost. Nothing is charged for a period that never began. */
  private async fail(c: pg.PoolClient, r: Rental, reason: string, message: string): Promise<void> {
    const p = await this.billing.current(c, r.id);
    if (this.billing.isOpen(p)) await this.billing.close(c, r, p, this.k.now());
    const quiet = await this.suspendQuietly(r);
    const keep = this.later((r.started_at ? this.k.s.stoppedKeepDays : this.k.s.failedKeepDays) * DAY_MS);
    await setState(this.k, c, r, 'failed', reason, {
      message, stop_reason: reason, backend_state: quiet ? 'suspended' : 'unknown', endpoints: null, stopped_at: this.k.now(), grace_until: null,
      delete_after: keep, deletion_notices: 0, next_check_at: this.later(quiet ? 0 : RETRY_MS),
    });
  }

  /** true: nothing of this rental can be running any more. */
  private async suspendQuietly(r: Rental): Promise<boolean> {
    try {
      await this.k.backends[r.backend].suspend(r.id);
      return true;
    } catch (e) {
      if (refused(e)) return true;
      this.k.log.warn({ rental_id: r.id, backend: r.backend, err: (e as Error).message }, 'backend suspend failed, will retry');
      return false;
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ running
  private async run(c: pg.PoolClient, r: Rental): Promise<void> {
    const now = this.k.now();
    const p = await this.billing.current(c, r.id);
    if (!p?.ends_at) return this.end(c, r, 'no_period', 'Your paid time ended. Your data is kept.');
    const before = r.backend_checked_at;

    if (!before || now.getTime() - before.getTime() >= POLL_MS) {
      const b = await this.k.backends[r.backend].get(r.id).catch((e: unknown): BackendRental | undefined => (
        isGone(e) ? { rental_id: r.id, state: 'deleted', endpoints: [], message: '' } : undefined));
      if (b?.state === 'deleted') return this.fail(c, r, 'platform_lost', 'The platform no longer has this rental. Please tell the club.');
      if (b?.state === 'suspended' && !r.paused_at) {
        if (b.restricted) {
          const kind = b.restricted.kind;
          const msg = `Your machine was stopped because of ${kind}. Files are kept. Contact the club.`;
          await this.end(c, r, `restricted:${kind}`, msg);
          await updateRental(this.k, c, r.id, { admin_locked: true, restricted: b.restricted, delete_after: null, next_check_at: NEVER });
          const existing = await c.query(`SELECT 1 FROM abuse_reports WHERE rental_id = $1 AND category = 'automatic' AND state = 'open' LIMIT 1`, [r.id]);
          if (!existing.rowCount) {
            await c.query(
              `INSERT INTO abuse_reports (rental_id, target, category, detail, reporter_sub, created_at, updated_at) VALUES ($1,$2,'automatic',$3,NULL,$4,$4)`,
              [r.id, r.label, `Stopped automatically: ${kind}. Facts: ${JSON.stringify(b.restricted.facts ?? {})}`.slice(0, 4000), now],
            );
          }
          await emitNotice(this.k, c, r, 'stopped', 'restricted');
          return;
        }
        // A machine nobody uses goes to sleep by itself. It is still rented; the member resumes it.
        if (!pausable(r) || b.reason !== 'idle') return this.end(c, r, 'platform_stopped', b.message || 'The platform stopped it. Your data is kept.');
        await this.markPaused(c, r, 'idle');
      }
      // Somebody or something started what is paused: the hours would run without anybody knowing.
      if (b?.state === 'running' && r.paused_at) await this.k.backends[r.backend].suspend(r.id).catch(() => undefined);
      if (b?.update) await this.tellFailedUpdate(c, r, b.update);
      if (b) await updateRental(this.k, c, r.id, { update_info: b.update ?? null, backend_state: b.state, ...(r.paused_at ? {} : { message: b.message }), backend_failed_at: b.state === 'failed' ? r.backend_failed_at ?? now : null, ...(b.endpoints.length ? { endpoints: b.endpoints } : {}), backend_checked_at: now });
      else await updateRental(this.k, c, r.id, { backend_checked_at: now });
    }

    if (r.weekly_hours && !r.paused_at) await this.watchHours(c, r);

    if (this.billing.isOpen(p) && now >= this.billing.settleAt(p)) {
      await this.billing.close(c, r, p, now);
      // Committed before anything else happens: from here the quantity is fixed.
      return updateRental(this.k, c, r.id, { next_check_at: now });
    }
    if (now >= p.ends_at) return this.nextPeriod(c, r, p);

    const warnAt = lastPart(r, p.ends_at, this.k.s.expiringFraction);
    if (r.state === 'active' && now >= warnAt) {
      if (r.periods_used >= r.periods_planned) return setState(this.k, c, r, 'expiring', 'time_running_out', { next_check_at: this.nextCheck(p) });
      // Looked up once per period, when the last part of it begins.
      if (!r.token_exempt && (!before || before < warnAt)) {
        const s = await this.k.ledger.summary(r.owner_sub).catch(() => undefined);
        if (s && !s.exempt && s.balance < r.price_per_period) return setState(this.k, c, r, 'expiring', 'balance_low', { next_check_at: this.nextCheck(p) });
      }
    }
    await updateRental(this.k, c, r.id, { next_check_at: now < warnAt ? earliest(this.nextCheck(p), warnAt) : this.nextCheck(p) });
  }

  /** An automatic update that failed: one notice per commit (or per trouble with the repository), however often we look. */
  private async tellFailedUpdate(c: pg.PoolClient, r: Rental, u: UpdateInfo): Promise<void> {
    const about = u.failed && (u.failed.commit ?? `repository: ${u.failed.reason}`);
    if (!u.auto || !about || about === r.update_notified) return;
    // The member pressed "Update now" and is looking at the page.
    const byHand = (await c.query(`SELECT 1 FROM audit_log WHERE rental_id = $1 AND action IN ('rebuild', 'source') AND created_at > $2 LIMIT 1`, [r.id, new Date(this.k.now().getTime() - 30 * 60_000)])).rowCount;
    if (!byHand) await emitNotice(this.k, c, r, r.state, 'update_failed');
    await updateRental(this.k, c, r.id, { update_notified: about });
  }

  /** Two notices. Paid Linux rentals end when their hours are used up (files kept 7 days); free plans pause until Monday and delete nothing. */
  private async watchHours(c: pg.PoolClient, r: Rental): Promise<void> {
    const left = await this.hours.left(c, r);
    if (left === undefined) return;
    if (left <= 0) {
      if (r.price_per_period > 0) {
        return this.end(c, r, 'hours_used', `Your ${r.weekly_hours} hours are used up. Files are kept for ${this.k.s.stoppedKeepDays} days. Start a new session or switch plans to continue.`);
      }
      return this.pause(c, r, 'hours').catch((e: unknown) => this.k.log.warn({ rental_id: r.id, err: (e as Error).message }, 'pause failed, will retry'));
    }
    const week = this.hours.week();
    const sent = r.hours_week?.getTime() === week.getTime() ? r.hours_notices : 0;
    const due = HOUR_NOTICES.filter((m) => left <= m * 60).length;
    if (due <= sent) return;
    await emitNotice(this.k, c, r, 'expiring', `hours_${HOUR_NOTICES[due - 1]}_left`);
    await updateRental(this.k, c, r.id, { hours_week: week, hours_notices: due });
  }

  /** Stops the machine and keeps the rental. Throws when the platform does not do it. */
  async pause(c: pg.PoolClient, r: Rental, reason: NonNullable<Rental['pause_reason']>, actor = 'system'): Promise<void> {
    await this.k.backends[r.backend].suspend(r.id);
    await this.markPaused(c, r, reason, actor);
  }

  private async markPaused(c: pg.PoolClient, r: Rental, reason: NonNullable<Rental['pause_reason']>, actor = 'system'): Promise<void> {
    r.paused_at = this.k.now();
    await updateRental(this.k, c, r.id, { paused_at: r.paused_at, pause_reason: reason, running_since: null, backend_state: 'suspended', backend_failed_at: null, message: PAUSED[reason] });
    await audit(this.k, c, actor, 'pause', r.id, { reason });
  }

  private nextCheck(p: BillingPeriod): Date {
    return earliest(p.ends_at!, this.later(POLL_MS), this.billing.isOpen(p) ? this.billing.settleAt(p) : undefined);
  }

  /** The current period is over and closed. Periods follow each other without a gap, also after an outage of this service. */
  private async nextPeriod(c: pg.PoolClient, r: Rental, p: BillingPeriod): Promise<void> {
    const now = this.k.now();
    const start = p.ends_at!;
    if (r.periods_used >= r.periods_planned) return this.end(c, r, 'time_used_up', 'Your booked time ended. Your data is kept.');
    const graceMs = part(r, this.k.s.graceFraction, WEEK_GRACE_S) * 1000;
    const graceUntil = new Date(start.getTime() + graceMs);
    try {
      const h = await this.billing.hold(r, p.n + 1);
      const ends = new Date(start.getTime() + periodSeconds(r) * 1000);
      await this.billing.store(c, r.id, h, start, ends);
      const next = await this.billing.current(c, r.id);
      if (r.period === 'week' && next) await this.billing.payNow(c, next);
      await setState(this.k, c, r, 'active', 'renewed', {
        active_until: ends, periods_used: r.periods_used + 1, token_exempt: h.free, grace_until: null, next_check_at: now,
      });
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      if (e.code === 'insufficient_funds') {
        if (now >= graceUntil) return this.end(c, r, 'no_tokens', 'Your tokens ran out. Your data is kept: earn tokens and start it again.');
        return setState(this.k, c, r, 'expiring', 'no_tokens', { grace_until: graceUntil, next_check_at: earliest(graceUntil, this.later(Math.max(60_000, graceMs / 20))) });
      }
      if (e.terminal) return this.end(c, r, e.code, 'Your account cannot pay for this at the moment. Your data is kept.');
      if (now.getTime() - start.getTime() > LEDGER_PATIENCE_MS) return this.end(c, r, 'ledger_unavailable', 'Tokens could not be checked for a day. Your data is kept.');
      await updateRental(this.k, c, r.id, { next_check_at: this.later(RETRY_MS) });
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ stopping
  private async stopRequested(c: pg.PoolClient, r: Rental): Promise<void> {
    const q = r.stop_request ?? { by: 'system' as const, actor: 'system', reason: 'stopped', lock: false };
    await this.end(c, r, q.reason, q.by === 'member' ? 'Stopped. Your data is kept.' : 'Stopped by an administrator. Your data is kept.', r.stop_requested_at!, q);
  }

  /** Stop the compute, keep the data, settle what was used up to `at`. */
  private async end(c: pg.PoolClient, r: Rental, reason: string, message: string, at = this.k.now(), by?: Rental['stop_request']): Promise<void> {
    const p = await this.billing.current(c, r.id);
    if (this.billing.isOpen(p)) await this.billing.close(c, r, p, at);
    if (!(await this.suspendQuietly(r))) {
      // Billing has ended; only the machine is still to be stopped.
      return updateRental(this.k, c, r.id, { message: 'Stopping. The platform does not answer yet; we keep trying.', next_check_at: this.later(RETRY_MS) });
    }
    const locked = by?.lock ?? false;
    const keep = locked ? null : this.later((r.started_at ? this.k.s.stoppedKeepDays : this.k.s.failedKeepDays) * DAY_MS);
    await setState(this.k, c, r, 'stopped', reason, {
      stop_reason: reason, stopped_by: by && by.by !== 'member' ? by.actor : null, backend_state: 'suspended', endpoints: null, message, stopped_at: this.k.now(),
      paused_at: null, pause_reason: null, running_since: null, active_until: null, grace_until: null, admin_locked: locked, delete_after: keep, deletion_notices: 0, stop_requested_at: null, stop_request: null,
      next_check_at: this.k.now(), // idle() decides when to look again
    });
    await audit(this.k, c, by?.actor ?? 'system', by?.by === 'admin' ? 'admin_stop' : by ? 'stop' : 'expire', r.id, { reason });
  }

  // ------------------------------------------------------------------------------------------------------------------ stopped, failed
  private async idle(c: pg.PoolClient, r: Rental): Promise<void> {
    if (r.state === 'failed' && r.backend_state === 'unknown' && !r.delete_requested) {
      const quiet = await this.suspendQuietly(r);
      return updateRental(this.k, c, r.id, quiet ? { backend_state: 'suspended', next_check_at: this.k.now() } : { next_check_at: this.later(RETRY_MS) });
    }
    if (r.state === 'stopped' && r.period === 'week' && !r.delete_requested && !r.admin_locked && (await this.keepAsCopy(c, r))) return;
    const due = r.delete_requested || (!r.admin_locked && r.delete_after && this.k.now() >= r.delete_after);
    if (!due) return this.remind(c, r);
    if (!r.delete_requested && (await this.lastExport(c, r))) return;
    try {
      // "Delete permanently" and a closed account take the copies along.
      await this.k.backends[r.backend].delete(r.id, r.delete_requested);
    } catch (e) {
      if (!isGone(e)) {
        this.k.log.warn({ rental_id: r.id, err: (e as Error).message }, 'backend delete failed, will retry');
        return updateRental(this.k, c, r.id, { next_check_at: this.later(5 * 60_000) });
      }
    }
    await setState(this.k, c, r, 'deleted', r.stop_reason === 'account_closed' ? 'account_closed' : r.delete_requested ? 'delete_requested' : 'kept_long_enough', {
      deleted_at: this.k.now(), backend_state: 'deleted', endpoints: null, claim_name: null, spec: {}, env_names: [], message: 'Deleted.', next_check_at: NEVER, delete_after: null,
    });
    if (r.delete_requested) await c.query(`UPDATE rental_exports SET state = 'deleted', updated_at = $2 WHERE rental_id = $1`, [r.id, this.k.now()]);
    await audit(this.k, c, r.delete_requested ? r.owner_sub : 'system', 'delete', r.id);
  }

  /**
   * After a week has ended: one last copy, then the platform's place is free and the copy stays for 7 days. true: done, or waiting for the copy.
   * false: there is no copy (exports are off, or it failed). Then the data itself stays on the platform for these days.
   */
  private async keepAsCopy(c: pg.PoolClient, r: Rental): Promise<boolean> {
    if (!this.k.s.autoExport || !this.exports.on || !r.started_at) return false;
    let last = (await this.exports.list(r.id)).find((x) => x.requested_by === 'system' && x.created_at >= r.stopped_at!);
    if (!last) {
      try {
        last = await this.exports.start(c, r, 'system');
      } catch (e) {
        if (refused(e)) return false;
        // A silent platform: try again, but not for longer than the data stays anyway.
        if (r.delete_after && this.k.now() >= r.delete_after) return false;
        await updateRental(this.k, c, r.id, { next_check_at: this.later(RETRY_MS) });
        return true;
      }
    }
    if (last.state === 'running') {
      await updateRental(this.k, c, r.id, { message: 'Creating the backup.', next_check_at: this.later(10_000) });
      return true;
    }
    if (last.state !== 'ready' && last.state !== 'empty') {
      if (r.message !== last.message && last.message) await updateRental(this.k, c, r.id, { message: `No backup: ${last.message}` });
      return false;
    }
    await this.k.backends[r.backend].delete(r.id);
    const until = new Date((last.finished_at ?? this.k.now()).getTime() + EXPORT_DAYS * DAY_MS);
    // No event: for the member nothing is gone yet. It is sent when the copy is.
    await updateRental(this.k, c, r.id, {
      state: 'deleted', deleted_at: this.k.now(), backend_state: 'deleted', endpoints: null, message: last.state === 'ready' ? 'The backup is available.' : 'There was no stored data to back up.', kept_until: until, delete_after: until, next_check_at: NEVER,
    });
    await audit(this.k, c, 'system', 'kept_as_copy', r.id, { until: until.toISOString(), empty: last.state === 'empty' });
    return true;
  }

  /** The end of the last copies: their 7 days are over, or the member does not want them any more. */
  async purge(limit = 20): Promise<number> {
    const { rows } = await this.k.pool.query<{ id: string }>(`SELECT id FROM rentals WHERE state = 'deleted' AND (purge_copy OR kept_until <= $1) LIMIT $2`, [this.k.now(), limit]);
    let n = 0;
    for (const { id } of rows) {
      try {
        n += await tx(this.k.lockPool, async (c) => {
          const r = await lockRental(c, id, true);
          if (!r || r.state !== 'deleted' || !(r.purge_copy || r.kept_until)) return 0;
          if (r.purge_copy) await this.k.backends[r.backend].delete(id, true).catch((e: unknown) => { if (!isGone(e)) throw e; });
          await updateRental(this.k, c, id, { kept_until: null, purge_copy: false, delete_after: null, spec: {}, env_names: [], claim_name: null, message: 'Deleted.' });
          await c.query(`UPDATE rental_exports SET state = 'deleted', updated_at = $2 WHERE rental_id = $1`, [id, this.k.now()]);
          if (r.stop_reason !== 'account_closed') await emitLifecycle(this.k, c, r, 'deleted', r.purge_copy ? 'delete_requested' : 'kept_long_enough');
          return 1;
        });
      } catch (e) {
        this.k.log.warn({ rental_id: id, err: (e as Error).message }, 'copies not deleted yet, will retry');
      }
    }
    return n;
  }

  /** Tells the member 3 days and 1 day before. After an outage only the most urgent reminder is sent. */
  private async remind(c: pg.PoolClient, r: Rental): Promise<void> {
    if (r.admin_locked || !r.delete_after) return updateRental(this.k, c, r.id, { next_check_at: NEVER });
    const end = r.delete_after.getTime();
    const at = (days: number) => new Date(end - days * DAY_MS);
    // A rental that never ran has no data, and one kept for less than 3 days was told when it stopped.
    const plan = r.started_at ? REMIND_DAYS.filter((d) => !r.stopped_at || at(d) > r.stopped_at) : [];
    const passed = plan.filter((d) => this.k.now() >= at(d)).length;
    if (passed > r.deletion_notices) await emitDeletionReminder(this.k, c, r, r.delete_after);
    const next = plan[passed];
    await updateRental(this.k, c, r.id, { deletion_notices: Math.max(passed, r.deletion_notices), next_check_at: next === undefined ? r.delete_after : at(next) });
  }

  /** Before an automatic delete a last copy is made; it stays downloadable for 7 days. true: wait for it. */
  private async lastExport(c: pg.PoolClient, r: Rental): Promise<boolean> {
    if (!this.k.s.autoExport || !this.exports.on || !r.started_at) return false;
    const [last] = await this.exports.list(r.id);
    const fresh = last && (!r.stopped_at || last.created_at >= r.stopped_at);
    if (fresh) {
      if (last.state !== 'running') return false;
      await updateRental(this.k, c, r.id, { next_check_at: this.later(5 * 60_000) });
      return true;
    }
    try {
      const x = await this.exports.start(c, r, 'system');
      if (x.state !== 'running') return false;
    } catch (e) {
      if (refused(e)) return false; // no exports on this platform, or nothing to export
      if (this.k.now().getTime() - r.delete_after!.getTime() > 3 * DAY_MS) return false;
    }
    await updateRental(this.k, c, r.id, { message: 'Making a last copy of your data before it is deleted.', next_check_at: this.later(5 * 60_000) });
    return true;
  }
}
