import { Counter, Gauge, type Registry } from 'prom-client';
import type pg from 'pg';
import { type Backend, BackendError, type BuildInfo, FEATURES, type Game, type Image } from '../backends/types.js';
import type { BackendName } from '../config.js';
import { type Db, tx } from '../db.js';
import { type Ledger, LedgerError } from '../ledger/client.js';
import { HttpProblem } from '../problem.js';
import type { S3Settings } from '../storage/presign.js';
import { Admin } from './admin.js';
import { Billing } from './billing.js';
import { emitLifecycle, setState } from './events.js';
import { Exports } from './exports.js';
import { Lifecycle } from './lifecycle.js';
import { Metering } from './metering.js';
import { PushDeploys } from './push.js';
import { FALLBACK_IMAGES, buildSpec, parseEnvLines, parseSource } from './spec.js';
import {
  type BillingPeriod, type Core, type Log, type Plan, type Rental, type Settings, type StopRequest, type User,
  ALL_STATES, LIVE_STATES, RENTAL_SELECT, UUID, audit, bookable, lockRental, updateRental,
} from './types.js';

export { ALL_STATES, LIVE_STATES, bookable, type Plan, type Rental, type RentalState, type Settings, type User } from './types.js';

const ledgerProblem = (e: LedgerError): HttpProblem => {
  if (e.code === 'insufficient_funds') return new HttpProblem(409, 'insufficient_funds', 'Not enough tokens', 'Your balance does not cover this. Earn tokens or pick a smaller plan.');
  if (e.code === 'account_inactive') return new HttpProblem(409, 'account_inactive', 'Your account is not active');
  if (!e.terminal) return new HttpProblem(503, 'ledger_unavailable', 'Tokens cannot be checked right now', 'Please try again in a minute.');
  return new HttpProblem(502, 'ledger_refused', 'The token ledger refused this', e.code);
};

const backendProblem = (e: unknown): unknown => {
  if (!(e instanceof BackendError)) return e;
  if (e.status === 429) return new HttpProblem(429, 'platform_limit', 'Not now', e.message);
  if (e.terminal) return new HttpProblem(e.status === 404 ? 404 : 409, 'platform_refused', 'The platform refused this', e.message);
  return new HttpProblem(503, 'backend_unavailable', 'The platform did not answer', 'Please try again in a minute.');
};

/** Said wherever data can be lost while exports are off. */
export const KEEP_COPY = 'Keep a copy of everything important in git or on your own computer.';

const noRental = () => new HttpProblem(404, 'unknown_rental', 'No such rental');

export interface Forecast {
  /** Tokens the periods still booked will cost, on top of what is reserved now. */
  booked: number;
  /** Only when the balance does not cover them: about how many hours it lasts. */
  hoursLeft: number | undefined;
}

/** The rental core: catalogue, what members do with their rentals, and the parts that work in the background. */
export class Rentals {
  readonly k: Core;
  readonly billing: Billing;
  readonly exports: Exports;
  readonly lifecycle: Lifecycle;
  readonly metering: Metering;
  readonly admin: Admin;
  readonly push: PushDeploys;

  constructor(o: {
    pool: Db; lockPool: Db; ledger: Ledger; backends: Record<BackendName, Backend>; settings: Settings; registry: Registry; s3?: S3Settings;
    now?: () => Date; log?: Log;
  }) {
    const registers = [o.registry];
    this.k = {
      pool: o.pool, lockPool: o.lockPool, ledger: o.ledger, backends: o.backends, s: o.settings, now: o.now ?? (() => new Date()), log: o.log ?? console,
      transitions: new Counter({ name: 'rental_transitions_total', help: 'Rental state changes', labelNames: ['backend', 'state'], registers }),
      ledgerCalls: new Counter({ name: 'rental_ledger_calls_total', help: 'Ledger calls by op and outcome', labelNames: ['op', 'outcome', 'mode'], registers }),
    };
    this.billing = new Billing(this.k);
    this.exports = new Exports(this.k, o.s3);
    this.lifecycle = new Lifecycle(this.k, this.billing, this.exports);
    this.metering = new Metering(this.k);
    this.admin = new Admin(this.k, this.lifecycle);
    this.push = new PushDeploys(this.k);

    const pool = o.pool;
    const gauge = (name: string, help: string, labels: string[], sql: string) => new Gauge({
      name, help, labelNames: labels, registers,
      async collect() {
        const { rows } = await pool.query<Record<string, string>>(sql).catch(() => ({ rows: [] as Record<string, string>[] }));
        this.reset();
        for (const { v, ...l } of rows) this.set(l, Number(v));
      },
    });
    gauge('rental_periods', 'Billing periods by state (closing: waiting for the ledger; written_off: never paid)', ['state'], 'SELECT state, count(*) AS v FROM billing_periods GROUP BY state');
    gauge('rental_usage_age_seconds', 'Seconds since a backend last reported usage', ['backend'], 'SELECT backend, extract(epoch FROM now() - coalesce(last_ok_at, created_at)) AS v FROM usage_cursors');
    gauge('rental_paused', 'Kill switch: 1 when new rentals are paused', ['scope'], 'SELECT scope, paused::int AS v FROM controls');
    gauge('rental_abuse_reports_open', 'Abuse reports nobody handled yet', [], `SELECT count(*) AS v FROM abuse_reports WHERE state = 'open'`);
  }

  /** The same rule as the ledger: every role is outside the token system. A teacher who is also a student pays. */
  isExempt(u: User): boolean {
    return u.roles.length > 0 && u.roles.every((r) => this.k.s.tokenExemptRoles.includes(r));
  }

  // ------------------------------------------------------------------------------------------------------------------ catalogue
  async plans(): Promise<Plan[]> {
    return (await this.k.pool.query<Plan>('SELECT * FROM plans WHERE active ORDER BY sort_order, name')).rows.filter((p) => this.k.backends[p.backend].mode !== 'off');
  }

  async plan(slug: string): Promise<Plan> {
    const p = (await this.k.pool.query<Plan>('SELECT * FROM plans WHERE slug = $1 AND active', [slug])).rows[0];
    if (!p || this.k.backends[p.backend].mode === 'off') throw new HttpProblem(404, 'unknown_plan', 'No such plan');
    return p;
  }

  private lists = new Map<string, { until: number; items: unknown[] | undefined }>();
  /** What a platform offers, asked for at most every `keepMs`. While it is silent the last answer serves, and it is asked again only every 30 seconds. */
  private async offered<T>(what: string, keepMs: number, ask: () => Promise<T[]>): Promise<T[] | undefined> {
    const had = this.lists.get(what) as { until: number; items: T[] | undefined } | undefined;
    if (had && Date.now() < had.until) return had.items;
    let next: { until: number; items: T[] | undefined };
    try {
      next = { items: await ask(), until: Date.now() + keepMs };
    } catch (e) {
      this.k.log.warn({ err: (e as Error).message }, `list of ${what} not available`);
      next = { items: had?.items, until: Date.now() + 30_000 };
    }
    this.lists.set(what, next);
    return next.items;
  }

  async games(): Promise<Game[]> {
    return (await this.offered('games', 300_000, () => this.k.backends['game-lobbies'].games())) ?? [];
  }

  /** A version of linux-instances without the list (404) has exactly the two systems of the first one. */
  async images(): Promise<Image[]> {
    return (await this.offered('systems', 60_000, () => this.k.backends['linux-instances'].images().catch((e: unknown) => {
      if (e instanceof BackendError && e.status === 404) return FALLBACK_IMAGES;
      throw e;
    }))) ?? FALLBACK_IMAGES;
  }

  async balance(u: User): Promise<number | undefined> {
    if (this.isExempt(u)) return undefined;
    try {
      return (await this.k.ledger.summary(u.sub)).balance;
    } catch (e) {
      this.k.log.warn({ err: (e as Error).message }, 'ledger summary failed');
      return undefined;
    }
  }

  forecast(rentals: Rental[], balance: number | undefined): Forecast {
    const paying = rentals.filter((r) => !r.token_exempt && (r.state === 'active' || r.state === 'expiring') && r.periods_planned > r.periods_used);
    const booked = paying.reduce((sum, r) => sum + r.price_per_period * (r.periods_planned - r.periods_used), 0);
    const perHour = paying.reduce((sum, r) => sum + r.price_per_period / (r.period === 'hour' ? 1 : 24), 0);
    return { booked, hoursLeft: perHour && balance !== undefined && booked > balance ? Math.floor(balance / perHour) : undefined };
  }

  // ------------------------------------------------------------------------------------------------------------------ reading
  /** The member's rentals. Deleted ones stay visible as long as their last export can be downloaded. */
  async mine(sub: string): Promise<Rental[]> {
    return (await this.k.pool.query<Rental>(
      `${RENTAL_SELECT} WHERE r.owner_sub = $1 AND (r.state <> 'deleted' OR r.deleted_at > $2)
        ORDER BY (r.state = 'deleted'), (r.state IN ('stopped', 'failed')), r.created_at DESC LIMIT 100`,
      [sub, new Date(this.k.now().getTime() - 7 * 86_400_000)])).rows;
  }

  async get(id: string): Promise<Rental | undefined> {
    if (!UUID.test(id)) return undefined;
    return (await this.k.pool.query<Rental>(`${RENTAL_SELECT} WHERE r.id = $1`, [id])).rows[0];
  }

  async owned(u: Pick<User, 'sub'>, id: string): Promise<Rental> {
    const r = await this.get(id);
    if (!r || r.owner_sub !== u.sub) throw noRental();
    return r;
  }

  async ledgerHistory(rentalId: string): Promise<{ op: string; reason: string; quantity: number; amount: number | null; outcome: string; mode: string; created_at: Date }[]> {
    return (await this.k.pool.query('SELECT op, reason, quantity, amount, outcome, mode, created_at FROM ledger_calls WHERE rental_id = $1 ORDER BY id DESC LIMIT 100', [rentalId])).rows;
  }

  async periods(rentalId: string): Promise<BillingPeriod[]> {
    return (await this.k.pool.query<BillingPeriod>('SELECT * FROM billing_periods WHERE rental_id = $1 ORDER BY n DESC LIMIT 100', [rentalId])).rows;
  }

  async usage(rentalId: string): Promise<{ seconds: number; cpuSeconds: number; egressBytes: number } | undefined> {
    const u = (await this.k.pool.query<{ n: string; s: number; cpu: number; out: number }>(
      `SELECT count(*) AS n, sum(seconds_running)::float8 AS s, sum((record->>'cpu_seconds')::float8) AS cpu, sum((record->>'egress_bytes')::float8) AS out
         FROM usage_records WHERE rental_id = $1`, [rentalId])).rows[0]!;
    return Number(u.n) ? { seconds: u.s, cpuSeconds: u.cpu ?? 0, egressBytes: u.out ?? 0 } : undefined;
  }

  async counts(): Promise<Record<string, number>> {
    const { rows } = await this.k.pool.query<{ state: string; n: string }>('SELECT state, count(*) AS n FROM rentals GROUP BY state');
    return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
  }

  // ------------------------------------------------------------------------------------------------------------------ renting
  /** Limits and kill switches. The caller holds the member's advisory lock, so two requests at once cannot both slip through. */
  private async mayStart(c: pg.PoolClient, sub: string, want: { backend: BackendName; resources: Plan['resources']; fresh: boolean }): Promise<void> {
    const { s, now } = this.k;
    if (this.k.backends[want.backend].mode === 'off') throw new HttpProblem(503, 'not_connected', 'Not available at the moment', 'This kind of rental is not available right now. Your data is kept.');
    const ctl = (await c.query<{ reason: string }>('SELECT reason FROM controls WHERE paused AND scope = ANY($1) AND NOT $2 = ANY(allowed_subs)', [['*', want.backend], sub])).rows[0];
    if (s.rentalsPaused || ctl) throw new HttpProblem(503, 'rentals_paused', 'Rentals are paused', ctl?.reason || 'The club paused new rentals for now.');
    const t = (await c.query<{ live: number; recent: number; cpu: number; mem: number; disk: number }>(
      `SELECT count(*) FILTER (WHERE r.state = ANY($2))::int AS live, count(*) FILTER (WHERE r.created_at > $3)::int AS recent,
              coalesce(sum((res.v->>'cpu_millicores')::int) FILTER (WHERE r.state = ANY($2)), 0)::int AS cpu,
              coalesce(sum((res.v->>'memory_mib')::int) FILTER (WHERE r.state = ANY($2)), 0)::int AS mem,
              coalesce(sum((res.v->>'storage_gib')::int) FILTER (WHERE r.state <> 'deleted'), 0)::int AS disk
         FROM rentals r JOIN plans p ON p.id = r.plan_id CROSS JOIN LATERAL (SELECT coalesce(r.resources, p.resources) AS v) res WHERE r.owner_sub = $1`,
      [sub, LIVE_STATES, new Date(now().getTime() - 3600_000)])).rows[0]!;
    const w = want.resources;
    if (t.live >= s.limits.maxActivePerUser) throw new HttpProblem(409, 'limit_reached', 'Rental limit reached', `You can run at most ${s.limits.maxActivePerUser} rentals at a time. Stop one first.`);
    if (t.cpu + w.cpu_millicores > s.limits.cpuMillicores || t.mem + w.memory_mib > s.limits.memoryMib) {
      throw new HttpProblem(409, 'limit_reached', 'Resource limit reached', `All your running rentals together can use at most ${s.limits.cpuMillicores / 1000} CPUs and ${s.limits.memoryMib / 1024} GiB of memory.`);
    }
    if (!want.fresh) return;
    if (t.recent >= s.limits.maxCreatesPerHour) throw new HttpProblem(429, 'rate_limited', 'Too many new rentals', 'Please wait a while before renting again.');
    if (t.disk + w.storage_gib > s.limits.storageGib) {
      throw new HttpProblem(409, 'limit_reached', 'Storage limit reached', `All your rentals together, stopped ones included, can keep at most ${s.limits.storageGib} GiB. Delete one you no longer need.`);
    }
  }

  private memberLock(c: pg.PoolClient, sub: string): Promise<unknown> {
    return c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rental-member:${sub}`]);
  }

  private count(raw: unknown, max: number, period: string): number {
    const n = Number(raw ?? 1);
    if (max < 1) throw new HttpProblem(400, 'invalid_request', 'Too long', 'This rental is already booked for the longest possible time.');
    if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpProblem(400, 'invalid_request', 'Please check the form', `Pick 1 to ${max} ${period}s.`);
    return n;
  }

  /** `requestId` comes from the form and becomes the rental id, so a double submit cannot rent twice. */
  async rent(u: User, planSlug: string, input: Record<string, unknown>, requestId: string): Promise<{ rental: Rental; envLost: boolean }> {
    if (!UUID.test(requestId)) throw new HttpProblem(400, 'invalid_request', 'Please reload the page and try again');
    const before = await this.get(requestId);
    if (before) {
      if (before.owner_sub !== u.sub) throw new HttpProblem(400, 'invalid_request', 'Please reload the page and try again');
      return { rental: before, envLost: false };
    }
    const plan = await this.plan(planSlug);
    const { spec, label, claim } = buildSpec(plan.backend, input, 
      plan.backend === 'game-lobbies' ? { games: await this.games() } : plan.backend === 'linux-instances' ? { images: await this.images() } : {}, this.k.s.appsDomain);
    const env = FEATURES[plan.backend]!.env ? parseEnvLines(input.env) : {};
    const periods = this.count(input.periods, bookable({ ...plan, periods_planned: 0, periods_used: 0, run_first_period: 0 }), plan.period);

    const id = requestId;
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      if ((await c.query('SELECT 1 FROM rentals WHERE id = $1', [id])).rowCount) return;
      await this.mayStart(c, u.sub, { backend: plan.backend, resources: plan.resources, fresh: true });
      if (claim && (await c.query('SELECT 1 FROM rentals WHERE claim_name = $1', [claim])).rowCount) throw new HttpProblem(409, 'name_taken', 'That site name is taken', 'Pick another name.');
      const who = { id, owner_sub: u.sub, ledger_reason: plan.ledger_reason, units_per_period: plan.units_per_period, token_exempt: this.isExempt(u), period: plan.period, plan_name: plan.name };
      const h = await this.billing.hold(who, 1).catch((e: unknown) => { throw e instanceof LedgerError ? ledgerProblem(e) : e; });
      try {
        const t = this.k.now();
        await c.query(
          `INSERT INTO rentals (id, owner_sub, owner_email, plan_id, backend, label, spec, state, token_exempt, claim_name, period, units_per_period, price_per_period,
                                ledger_reason, max_periods, resources, periods_planned, provision_started_at, next_check_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'requested',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$17,$17)`,
          [id, u.sub, u.email ?? null, plan.id, plan.backend, label, spec, h.free, claim ?? null, plan.period, plan.units_per_period, plan.display_tokens_per_period,
            plan.ledger_reason, plan.max_periods, plan.resources, periods, t,
            // With variables the PUT below must come first: only it can pass them on.
            new Date(t.getTime() + (Object.keys(env).length ? 20_000 : 0))]);
        await this.billing.store(c, id, h);
        await emitLifecycle(this.k, c, { id, owner_sub: u.sub, backend: plan.backend, plan_slug: plan.slug }, 'requested', 'member_rented');
        await audit(this.k, c, u.sub, 'rent', id, { plan: plan.slug, periods, exempt: h.free });
      } catch (e) {
        await this.billing.abandon(who, h);
        if ((e as { code?: string }).code === '23505') throw new HttpProblem(409, 'name_taken', 'That site name is taken', 'Pick another name.');
        throw e;
      }
    });

    let envLost = false;
    if (Object.keys(env).length) {
      envLost = !(await tx(this.k.lockPool, async (c) => {
        const r = await lockRental(c, id);
        if (!r || r.state !== 'requested') return false;
        const ok = await this.lifecycle.create(c, r, env);
        if (ok) await updateRental(this.k, c, id, { env_names: Object.keys(env).sort() });
        return ok;
      }));
    }
    return { rental: (await this.get(id))!, envLost };
  }

  /** Start again: a stopped rental with its data, or another try after a failure. */
  async resume(u: User, id: string, periodsIn: unknown): Promise<void> {
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      const r = await lockRental(c, id);
      if (!r || r.owner_sub !== u.sub) throw noRental();
      if (LIVE_STATES.includes(r.state)) return; // double click
      if (r.state !== 'stopped' && r.state !== 'failed' || r.delete_requested) throw new HttpProblem(409, 'not_stopped', 'This rental cannot be started');
      if (r.admin_locked) throw new HttpProblem(403, 'locked', 'Stopped by an administrator', 'Please contact the club. Your data is kept meanwhile.');
      const base = { ...r, periods_planned: r.periods_used, run_first_period: r.periods_used };
      const periods = this.count(periodsIn, bookable(base), r.period);
      await this.mayStart(c, u.sub, { backend: r.backend, resources: r.resources, fresh: false });
      r.token_exempt = this.isExempt(u);
      const n = ((await this.billing.current(c, id))?.n ?? 0) + 1;
      const h = await this.billing.hold(r, n).catch((e: unknown) => { throw e instanceof LedgerError ? ledgerProblem(e) : e; });
      try {
        await this.billing.store(c, id, h);
        const t = this.k.now();
        await setState(this.k, c, r, 'requested', r.state === 'failed' ? 'member_retried' : 'member_resumed', {
          // A PUT for something the platform lost would make a new, empty one under the old name.
          pending_op: r.started_at && (r.state === 'stopped' || r.stop_reason === 'platform_lost') ? 'resume' : 'create', periods_planned: r.periods_used + periods, token_exempt: h.free,
          provision_started_at: t, next_check_at: t, delete_after: null, stop_reason: null, stopped_by: null, stopped_at: null, stop_requested_at: null,
          stop_request: null, message: 'Starting.',
        });
        await audit(this.k, c, u.sub, 'resume', id, { periods, exempt: h.free });
      } catch (e) {
        await this.billing.abandon(r, h);
        throw e;
      }
    });
  }

  /** Book more periods. Each one is still paid when it begins. */
  async extend(u: User, id: string, periodsIn: unknown, requestId: string): Promise<void> {
    if (!UUID.test(requestId)) throw new HttpProblem(400, 'invalid_request', 'Please reload the page and try again');
    await tx(this.k.lockPool, async (c) => {
      const r = await lockRental(c, id);
      if (!r || r.owner_sub !== u.sub) throw noRental();
      // A repeated submit of the same form (double click, reload) does nothing the second time.
      const done = await c.query(`SELECT 1 FROM audit_log WHERE rental_id = $1 AND action = 'extend' AND detail->>'request_id' = $2`, [id, requestId]);
      if (done.rowCount) return;
      if ((r.state !== 'active' && r.state !== 'expiring') || r.stop_requested_at) throw new HttpProblem(409, 'not_active', 'Only a running rental can be extended');
      const periods = this.count(periodsIn, bookable(r), r.period);
      // "Ending soon" because of the booked time is over now; because of the balance it is not.
      const ending = r.state === 'expiring' && r.periods_used >= r.periods_planned;
      await setState(this.k, c, r, ending ? 'active' : r.state, 'extended', { periods_planned: r.periods_planned + periods, ...(ending ? { backend_checked_at: null } : {}), next_check_at: this.k.now() });
      await audit(this.k, c, u.sub, 'extend', id, { periods, request_id: requestId });
    });
  }

  // ------------------------------------------------------------------------------------------------------------------ stopping
  /** Written down first, then done. If the platform is silent the engine keeps trying; billing stops now in any case. */
  async stop(u: User, id: string): Promise<void> {
    await this.owned(u, id);
    await this.admin.requestStop(id, { by: 'member', actor: u.sub, reason: 'stopped_by_member', lock: false } satisfies StopRequest);
  }

  /** Stops it if needed and deletes the data at once. */
  async remove(u: User, id: string): Promise<void> {
    const now = this.k.now();
    await tx(this.k.lockPool, async (c) => {
      const r = await lockRental(c, id);
      if (!r || r.owner_sub !== u.sub) throw noRental();
      if (r.state === 'deleted' || r.delete_requested) return;
      if (r.admin_locked || r.stop_request?.lock) throw new HttpProblem(403, 'locked', 'Stopped by an administrator', 'Please contact the club.');
      const stop: Partial<Rental> = LIVE_STATES.includes(r.state) && !r.stop_requested_at
        ? { stop_requested_at: now, stop_request: { by: 'member', actor: u.sub, reason: 'deleted_by_member', lock: false } } : {};
      await updateRental(this.k, c, id, { ...stop, delete_requested: true, delete_requested_at: now, message: 'Being deleted.', next_check_at: now });
      await audit(this.k, c, u.sub, 'delete_requested', id);
    });
    await this.lifecycle.step(id); // stop
    await this.lifecycle.step(id); // delete
  }

  // ------------------------------------------------------------------------------------------------------------------ owner tools
  private async tool(u: User, id: string, feature: keyof (typeof FEATURES)[string], running: boolean): Promise<Rental> {
    const r = await this.owned(u, id);
    if (!FEATURES[r.backend]?.[feature]) throw new HttpProblem(404, 'not_offered', 'Not offered for this kind of rental');
    if (r.state === 'deleted' || (running && !['provisioning', 'active', 'expiring'].includes(r.state))) throw new HttpProblem(409, 'not_running', 'This rental is not running');
    return r;
  }

  private async ask<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { throw backendProblem(e); }
  }

  async logs(u: User, id: string, tail = 500): Promise<string> {
    const r = await this.tool(u, id, 'logs', false);
    return this.ask(() => this.k.backends[r.backend].logs(id, tail));
  }

  async builds(u: User, id: string): Promise<BuildInfo[]> {
    const r = await this.tool(u, id, 'builds', false);
    return this.ask(() => this.k.backends[r.backend].builds(id));
  }

  async buildLog(u: User, id: string, buildId: string): Promise<string> {
    if (!UUID.test(buildId)) throw new HttpProblem(404, 'unknown_build', 'No such build');
    const r = await this.tool(u, id, 'builds', false);
    return this.ask(() => this.k.backends[r.backend].buildLog(id, buildId));
  }

  async restart(u: User, id: string): Promise<void> {
    const r = await this.tool(u, id, 'restart', true);
    await this.ask(() => this.k.backends[r.backend].restart(id));
    await audit(this.k, this.k.pool, u.sub, 'restart', id);
  }

  /** Publishes the newest commit. Pressing twice is safe. */
  async rebuild(u: User, id: string): Promise<void> {
    const r = await this.tool(u, id, 'source', true);
    if ((await this.push.get(id))?.deployed_commit) {
      // The platform was given one exact commit by a push. "The newest" means the branch again, and a changed source makes it build.
      await tx(this.k.lockPool, async (c) => {
        const now = (await lockRental(c, id))!;
        await this.ask(() => this.k.backends[r.backend].put(id, { owner_sub: now.owner_sub, plan: now.resources, spec: now.spec }));
        await this.push.forget(c, id);
      });
    } else await this.ask(() => this.k.backends[r.backend].rebuild(id));
    await audit(this.k, this.k.pool, u.sub, 'rebuild', id);
  }

  /** Values go to the backend and nowhere else; the core keeps the names. */
  async patchEnv(u: User, id: string, lines: unknown, unsetIn: string[]): Promise<void> {
    const set = parseEnvLines(lines);
    await this.tool(u, id, 'env', false);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      if (r.state === 'deleted') throw noRental();
      const unset = unsetIn.filter((n) => r.env_names.includes(n) && !(n in set));
      if (!Object.keys(set).length && !unset.length) throw new HttpProblem(400, 'invalid_request', 'Nothing to change', 'Write NAME=value lines or tick a variable to remove.');
      await this.ask(() => this.k.backends[r.backend].patchEnv(id, { set, unset }));
      const names = [...new Set([...r.env_names, ...Object.keys(set)])].filter((n) => !unset.includes(n)).sort();
      await updateRental(this.k, c, id, { env_names: names, backend_checked_at: null });
      await audit(this.k, c, u.sub, 'env', id, { set: Object.keys(set), unset });
    });
  }

  /** Builds and deploys another repository, branch, tag or commit. Data and variables stay. */
  async changeSource(u: User, id: string, input: Record<string, unknown>): Promise<void> {
    const source = parseSource(input);
    await this.tool(u, id, 'source', true);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      const { git_ref: _ref, root_dir: _dir, ...rest } = r.spec;
      const spec = { ...rest, ...source };
      await this.ask(() => this.k.backends[r.backend].put(id, { owner_sub: r.owner_sub, plan: r.resources, spec }));
      await this.push.forget(c, id);
      if (!this.push.offered({ backend: r.backend, spec })) await this.push.set(c, id, false);
      await updateRental(this.k, c, id, { spec, backend_checked_at: null });
      await audit(this.k, c, u.sub, 'source', id, source);
    });
  }

  /** Follow the branch: every push to it is built. */
  async autoDeploy(u: User, id: string, on: boolean): Promise<void> {
    const r = await this.tool(u, id, 'source', false);
    if (on && !this.push.offered(r)) throw new HttpProblem(409, 'not_offered', 'Not offered for this repository', 'Only repositories in Campus Git can be built on every push.');
    await this.push.set(this.k.pool, id, on);
    await audit(this.k, this.k.pool, u.sub, on ? 'push_on' : 'push_off', id);
  }

  /** rental.state_changed of a platform: only a hint to look now. The state itself is always asked for, never taken from the message. */
  async lookNow(id: string): Promise<void> {
    await this.k.pool.query(`UPDATE rentals SET next_check_at = $2, backend_checked_at = NULL WHERE id = $1 AND state IN ('provisioning', 'active', 'expiring')`, [id, this.k.now()]);
  }

  async startExport(u: User, id: string): Promise<void> {
    await this.owned(u, id);
    if (!this.exports.on) throw new HttpProblem(404, 'not_offered', 'Exports are not offered', KEEP_COPY);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      if (r.state === 'deleted' || r.delete_requested) throw new HttpProblem(409, 'deleted', 'This rental was deleted');
      if (!r.started_at) throw new HttpProblem(409, 'nothing_to_export', 'Nothing to export', 'This rental never ran, so it has no data.');
      await this.ask(() => this.exports.start(c, r, u.sub));
    });
  }

  /** user.deleted: only this app reacts and tells the platforms. Everything of the person goes, without an export. */
  async forgetUser(sub: string): Promise<number> {
    const { rows } = await this.k.pool.query<{ id: string }>(
      `UPDATE rentals SET delete_requested = true, delete_requested_at = $2, stop_reason = 'account_closed', admin_locked = false, owner_email = NULL, next_check_at = $2, updated_at = $2,
              stop_requested_at = CASE WHEN state = ANY($3) THEN coalesce(stop_requested_at, $2) END,
              stop_request = CASE WHEN state = ANY($3) THEN $4::jsonb END
        WHERE owner_sub = $1 AND state <> 'deleted' RETURNING id`,
      [sub, this.k.now(), LIVE_STATES, JSON.stringify({ by: 'system', actor: 'system', reason: 'account_closed', lock: false } satisfies StopRequest)]);
    await this.k.pool.query('UPDATE rentals SET owner_email = NULL WHERE owner_sub = $1 AND owner_email IS NOT NULL', [sub]);
    await this.k.pool.query('UPDATE abuse_reports SET reporter_sub = NULL, updated_at = $2 WHERE reporter_sub = $1', [sub, this.k.now()]);
    await this.k.pool.query('DELETE FROM sessions WHERE sub = $1', [sub]);
    await this.k.pool.query('UPDATE controls SET allowed_subs = array_remove(allowed_subs, $1) WHERE $1 = ANY(allowed_subs)', [sub]);
    await audit(this.k, this.k.pool, 'system', 'account_closed', null, { owner_sub: sub, rentals: rows.length });
    return rows.length;
  }
}
