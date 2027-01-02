import { Counter, Gauge, type Registry } from 'prom-client';
import type pg from 'pg';
import { type Backend, BackendError, type BuildInfo, FEATURES, type Game, type Image, type LiveUsage, type UpdateInfo } from '../backends/types.js';
import { BACKENDS, type BackendName } from '../config.js';
import { type Db, type Q, tx } from '../db.js';
import { type Ledger, LedgerError } from '../ledger/client.js';
import { HttpProblem } from '../problem.js';
import type { S3Settings } from '../storage/presign.js';
import { Admin } from './admin.js';
import { Billing } from './billing.js';
import { emitLifecycle, emitNotice, setState } from './events.js';
import { Exports } from './exports.js';
import { Lifecycle } from './lifecycle.js';
import { Metering } from './metering.js';
import { FALLBACK_IMAGES, buildSpec, nameProblem, parseEnvLines, parseImage, parseSource } from './spec.js';
import { parseSshKey } from './sshkey.js';
import { lastPart, pausable } from './lifecycle.js';
import { Hours } from './hours.js';
import { Listings } from './listings.js';
import type { Scanner } from '../storage/scan.js';
import type { FileStore } from '../storage/store.js';
import { Places, type QueueEntry, TURN_MINUTES } from './places.js';
import {
  type BillingPeriod, type Core, type Kind, type Log, type Plan, type Rental, type Settings, type StopRequest, type User,
  ALL_STATES, LIVE_STATES, PERIOD_SECONDS, RENTAL_SELECT, UUID, audit, bookable, lockRental, updateRental,
} from './types.js';

export { ALL_STATES, LIVE_STATES, bookable, type Kind, type Plan, type Rental, type RentalState, type Settings, type User } from './types.js';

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
  readonly hours: Hours;
  readonly places: Places;
  readonly listings: Listings;

  constructor(o: {
    pool: Db; lockPool: Db; ledger: Ledger; backends: Record<BackendName, Backend>; settings: Settings; registry: Registry; s3?: S3Settings; files?: FileStore; scanner?: Scanner;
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
    this.hours = new Hours(this.k);
    this.places = new Places(this.k);
    this.listings = new Listings(this.k, o.files, o.scanner);
    this.lifecycle = new Lifecycle(this.k, this.billing, this.exports, this.hours);
    this.metering = new Metering(this.k, this.hours);
    this.admin = new Admin(this.k, this.lifecycle);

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

  /** Whether an address is free, and if not, a free one like it. */
  async nameState(raw: string, stage?: string | null): Promise<{ state: 'free' | 'taken' | 'invalid'; message?: string; suggestion?: string }> {
    const app = raw.trim().toLowerCase();
    const message = nameProblem(app);
    if (message) return { state: 'invalid', message };
    const taken = async (names: string[]) => new Set((await this.k.pool.query<{ claim_name: string }>('SELECT claim_name FROM rentals WHERE claim_name = ANY($1)', [names])).rows.map((r) => r.claim_name));
    if (!(await taken([app])).size) return { state: 'free' };
    const maker = (stage ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 15).replace(/-+$/, '');
    const ideas = [...(maker ? [maker] : []), ...Array.from({ length: 8 }, (_, i) => String(i + 2))]
      .map((end) => `${app.slice(0, 31 - end.length).replace(/-+$/, '')}-${end}`).filter((n) => !nameProblem(n));
    const gone = await taken(ideas);
    return { state: 'taken', suggestion: ideas.find((n) => !gone.has(n)) };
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
    const perHour = paying.reduce((sum, r) => sum + r.price_per_period / (PERIOD_SECONDS[r.period] / 3600), 0);
    return { booked, hoursLeft: perHour && balance !== undefined && booked > balance ? Math.floor(balance / perHour) : undefined };
  }

  // ------------------------------------------------------------------------------------------------------------------ reading
  /** Free running time a person has left this week, with the machine that runs right now. */
  async freeHours(sub: string, weeklyHours: number): Promise<number> {
    const r = (await this.k.pool.query<Rental>(`${RENTAL_SELECT} WHERE r.owner_sub = $1 AND r.kind = 'linux' AND r.period = 'week' AND r.price_per_period = 0 AND r.state IN ('active', 'expiring')`, [sub])).rows[0];
    return (r && (await this.hours.left(this.k.pool, r))) ?? this.hours.freeLeft(this.k.pool, sub, weeklyHours);
  }

  /** Most recent SSH public key used by this member, for auto-filling new Linux orders. */
  async lastSshKey(sub: string): Promise<string | undefined> {
    const row = (await this.k.pool.query<{ k: string }>(
      `SELECT spec->>'ssh_public_key' AS k FROM rentals WHERE owner_sub = $1 AND kind = 'linux' AND coalesce(spec->>'ssh_public_key', '') <> '' ORDER BY created_at DESC LIMIT 1`,
      [sub])).rows[0];
    return row?.k;
  }

  /** Uses a place, also while it is paused. */
  isLive(r: Rental): boolean {
    return LIVE_STATES.includes(r.state);
  }

  /** The member's rentals. Deleted ones stay visible as long as their last export can be downloaded. */
  async mine(sub: string): Promise<Rental[]> {
    return (await this.k.pool.query<Rental>(
      `${RENTAL_SELECT} WHERE r.owner_sub = $1 AND (r.state <> 'deleted' OR (r.kept_until > $2 AND NOT r.purge_copy AND NOT EXISTS (SELECT 1 FROM rentals n WHERE n.restored_rental = r.id AND n.state <> 'deleted')) OR (r.period <> 'week' AND r.deleted_at > $2::timestamptz - interval '7 days'))
        ORDER BY (r.state = 'deleted'), (r.state IN ('stopped', 'failed')), r.created_at DESC LIMIT 100`,
      [sub, this.k.now()])).rows;
  }

  /** What ended longer ago, for the history. */
  async history(sub: string, limit = 100): Promise<(Rental & { spent: number })[]> {
    const { rows } = await this.k.pool.query<Rental>(`${RENTAL_SELECT} WHERE r.owner_sub = $1 AND r.started_at IS NOT NULL AND r.kept_until IS NULL AND r.state IN ('stopped', 'failed', 'deleted') ORDER BY r.created_at DESC LIMIT $2`, [sub, limit]);
    const units = new Map((await this.k.pool.query<{ rental_id: string; n: number }>(
      `SELECT rental_id, sum(quantity)::float8 AS n FROM billing_periods WHERE rental_id = ANY($1) AND state IN ('closing', 'settled') GROUP BY 1`, [rows.map((r) => r.id)])).rows.map((x) => [x.rental_id, x.n]));
    return rows.map((r) => ({ ...r, spent: r.units_per_period ? ((units.get(r.id) ?? 0) * r.price_per_period) / r.units_per_period : 0 }));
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

  private live = new Map<string, { at: number; answer: Promise<LiveUsage> }>();
  /** For the two bars. Several open pages share one question; no answer means no number. */
  async usageNow(u: Pick<User, 'sub'>, id: string): Promise<LiveUsage> {
    const r = await this.owned(u, id);
    const none: LiveUsage = { cpu_percent: null, memory_percent: null };
    if ((r.state !== 'active' && r.state !== 'expiring') || r.paused_at) return none;
    const now = Date.now();
    const had = this.live.get(id);
    if (had && now - had.at < 10_000) return had.answer;
    if (this.live.size > 2000) this.live.clear();
    const answer = this.k.backends[r.backend].usageNow(id).catch(() => none);
    this.live.set(id, { at: now, answer });
    return answer;
  }

  async counts(): Promise<Record<string, number>> {
    const { rows } = await this.k.pool.query<{ state: string; n: string }>('SELECT state, count(*) AS n FROM rentals GROUP BY state');
    return Object.fromEntries(rows.map((r) => [r.state, Number(r.n)]));
  }

  /** The limits of today: the settings file, with what an admin changed. */
  async limits(c: Q = this.k.pool): Promise<Settings['limits']> {
    const set = Object.fromEntries((await c.query<{ name: string; value: number }>('SELECT name, value FROM app_limits')).rows.map((x) => [x.name, x.value]));
    const l = this.k.s.limits;
    return { ...l, maxActivePerUser: set.max_rentals ?? l.maxActivePerUser, maxCreatesPerHour: set.creates_per_hour ?? l.maxCreatesPerHour, cpuMillicores: set.cpu_millicores ?? l.cpuMillicores, memoryMib: set.memory_mib ?? l.memoryMib, storageGib: set.storage_gib ?? l.storageGib };
  }

  // ------------------------------------------------------------------------------------------------------------------ renting
  /** Limits and kill switches. The caller holds the member's advisory lock, so two requests at once cannot both slip through. */
  private async mayStart(c: pg.PoolClient, sub: string, want: { backend: BackendName; resources: Plan['resources']; fresh: boolean; free: boolean }): Promise<void> {
    const { s, now } = this.k;
    if (this.k.backends[want.backend].mode === 'off') throw new HttpProblem(503, 'not_connected', 'Not available at the moment', 'This kind of rental is not available right now. Your data is kept.');
    if (await this.admin.isBlocked(sub, c)) throw new HttpProblem(403, 'person_blocked', 'Your account cannot rent services', 'An administrator blocked new rentals for your account. Please contact the club.');
    const ctl = (await c.query<{ reason: string }>('SELECT reason FROM controls WHERE paused AND scope = ANY($1) AND NOT $2 = ANY(allowed_subs)', [['*', want.backend], sub])).rows[0];
    if (s.rentalsPaused || ctl) throw new HttpProblem(503, 'rentals_paused', 'Rentals are paused', ctl?.reason || 'The club paused new rentals for now.');
    const t = (await c.query<{ live: number; free: number; recent: number; cpu: number; mem: number; disk: number }>(
      `SELECT count(*) FILTER (WHERE r.state = ANY($2))::int AS live, count(*) FILTER (WHERE r.state = ANY($2) AND r.period = 'week' AND r.price_per_period = 0 AND r.backend = $4)::int AS free, count(*) FILTER (WHERE r.created_at > $3)::int AS recent,
              coalesce(sum((res.v->>'cpu_millicores')::int) FILTER (WHERE r.state = ANY($2)), 0)::int AS cpu,
              coalesce(sum((res.v->>'memory_mib')::int) FILTER (WHERE r.state = ANY($2)), 0)::int AS mem,
              coalesce(sum((res.v->>'storage_gib')::int) FILTER (WHERE r.state <> 'deleted'), 0)::int AS disk
         FROM rentals r JOIN plans p ON p.id = r.plan_id CROSS JOIN LATERAL (SELECT coalesce(r.resources, p.resources) AS v) res WHERE r.owner_sub = $1`,
      [sub, LIVE_STATES, new Date(now().getTime() - 3600_000), want.backend])).rows[0]!;
    const w = want.resources;
    const limits = await this.limits(c);
    if (t.live >= limits.maxActivePerUser) throw new HttpProblem(409, 'limit_reached', 'Rental limit reached', `You can hold at most ${limits.maxActivePerUser} rentals at a time, paused ones included. Delete one first.`);
    if (want.free && t.free) throw new HttpProblem(409, 'free_limit', want.backend === 'hosting' ? 'Only one free website is possible' : 'Only one free instance is possible', want.backend === 'hosting' ? 'Delete your free website first, or choose a paid plan.' : 'Delete your free instance first, also when it is paused, or choose a paid plan.');
    if (t.cpu + w.cpu_millicores > limits.cpuMillicores || t.mem + w.memory_mib > limits.memoryMib) {
      throw new HttpProblem(409, 'limit_reached', 'Resource limit reached', `All your running rentals together can use at most ${limits.cpuMillicores / 1000} CPUs and ${limits.memoryMib / 1024} GiB of memory.`);
    }
    if (!want.fresh) return;
    if (t.recent >= limits.maxCreatesPerHour) throw new HttpProblem(429, 'rate_limited', 'Too many new rentals', 'Please wait a while before renting again.');
    if (t.disk + w.storage_gib > limits.storageGib) {
      throw new HttpProblem(409, 'limit_reached', 'Storage limit reached', `You are using ${t.disk} of ${limits.storageGib} GiB (stopped/ended rentals kept for 7 days count too), and this plan needs ${w.storage_gib} GiB more. Delete one you no longer need first.`);
    }
  }

  /** A place of the service, or the reason why not. Called inside the transaction that then uses it. */
  private async takePlace(c: pg.PoolClient, sub: string, backend: BackendName, free: boolean, o: { freeHours?: number; paidAlready?: boolean } = {}): Promise<void> {
    const { freeHours } = o;
    if (freeHours && (await this.hours.freeLeft(c, sub, freeHours)) <= 0) throw new HttpProblem(409, 'hours_used', 'Weekly free hours used', 'New hours are available on Monday. You can also choose a paid plan.');
    await this.places.lock(c, backend);
    const turn = (await c.query<{ id: string }>(`SELECT id FROM queue_entries WHERE owner_sub = $1 AND backend = $2 AND state = 'offered' AND expires_at > $3 FOR UPDATE`, [sub, backend, this.k.now()])).rows[0];
    if (turn) return this.places.finish(c, turn.id, 'done');
    const room = this.places.room(await this.places.load(backend, c, sub), free);
    if (room === 'busy' && !o.paidAlready) throw new HttpProblem(409, 'busy', 'The server is under high load', 'Paid plans are temporarily unavailable, so no tokens are spent on reduced performance.');
    if (room === 'full') throw new HttpProblem(409, 'full', 'All places are currently in use', 'You may join the queue. Tokens are charged only when it is your turn and your service starts.');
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

  /** Holds the tokens and writes the rental down. The caller has checked everything, in the same transaction. */
  private async insert(c: pg.PoolClient, u: User, plan: Plan, o: { id: string; kind: Kind; spec: Record<string, unknown>; label: string; claim?: string; periods: number; hasEnv?: boolean; from?: { rental: string; exportId: string | null } }): Promise<void> {
    const { id, kind, spec, label, claim, periods, hasEnv } = o;
    const who = { id, owner_sub: u.sub, ledger_reason: plan.ledger_reason, units_per_period: plan.units_per_period, token_exempt: this.isExempt(u), period: plan.period, plan_name: plan.period === 'week' ? `${{ website: 'Hosting', game: 'Game server', linux: 'Linux', room: 'Game room' }[kind]}, ${plan.name}` : plan.name };
    const h = await this.billing.hold(who, 1).catch((e: unknown) => { throw e instanceof LedgerError ? ledgerProblem(e) : e; });
    try {
      const t = this.k.now();
      await c.query(
        `INSERT INTO rentals (id, owner_sub, owner_email, plan_id, backend, label, spec, state, token_exempt, claim_name, period, units_per_period, price_per_period,
                              ledger_reason, max_periods, resources, periods_planned, provision_started_at, next_check_at, created_at, updated_at, kind, weekly_hours, restore_from, restored_rental)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'requested',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$17,$17,$19,$20,$21,$22)`,
        [id, u.sub, u.email ?? null, plan.id, plan.backend, label, spec, h.free, claim ?? null, plan.period, plan.units_per_period, plan.display_tokens_per_period,
          plan.ledger_reason, plan.max_periods, plan.resources, periods, t,
          // With variables the PUT below must come first: only it can pass them on.
          new Date(t.getTime() + (hasEnv ? 20_000 : 0)), kind, plan.weekly_hours, o.from?.exportId ?? null, o.from?.rental ?? null]);
      await this.billing.store(c, id, h);
      await emitLifecycle(this.k, c, { id, owner_sub: u.sub, backend: plan.backend, plan_slug: plan.slug }, 'requested', 'member_rented');
      await audit(this.k, c, u.sub, 'rent', id, { plan: plan.slug, kind, periods, exempt: h.free, ...(o.from ? { from: o.from.rental } : {}) });
    } catch (e) {
      await this.billing.abandon(who, h);
      if ((e as { code?: string }).code === '23505') throw new HttpProblem(409, 'name_taken', 'This name is taken', 'Choose another name.');
      throw e;
    }
  }

  /** Whether "Restart" can keep its promise: a new rental, filled from the copy (or empty, when there was nothing to copy). */
  restorable(r: Rental): boolean {
    return r.state === 'deleted' && !!r.kept_until && r.kept_until > this.k.now() && !r.purge_copy && this.k.s.restoreBackends.includes(r.backend) && typeof (r.spec.app ?? r.spec.image) === 'string';
  }

  /** The same service again, as a new rental on the same plan at today's price. The copy stays until its 7 days are over. */
  async restartFromCopy(u: User, id: string, requestId: string): Promise<string> {
    if (!UUID.test(requestId)) throw new HttpProblem(400, 'invalid_request', 'Please reload the page and try again');
    const had = await this.get(requestId);
    if (had?.owner_sub === u.sub) return had.id;
    const old = await this.owned(u, id);
    if (!this.restorable(old)) throw new HttpProblem(409, 'not_restorable', 'This service cannot be restarted', 'Its backup is no longer available.');
    const plan = await this.plan(old.plan_slug);
    const free = plan.display_tokens_per_period === 0;
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      const r = (await lockRental(c, id))!;
      if (!this.restorable(r) || (await c.query(`SELECT 1 FROM rentals WHERE restored_rental = $1 AND state <> 'deleted'`, [id])).rowCount) throw new HttpProblem(409, 'not_restorable', 'This service was restarted already');
      const copy = (await this.exports.list(id)).find((x) => this.exports.available(x));
      await this.mayStart(c, u.sub, { backend: r.backend, resources: plan.resources, fresh: true, free });
      await this.takePlace(c, u.sub, r.backend, free, free && plan.weekly_hours ? { freeHours: plan.weekly_hours } : {});
      const claim = r.backend === 'hosting' ? String(r.spec.app) : undefined;
      if (claim) {
        await updateRental(this.k, c, id, { claim_name: null });
        if ((await c.query('SELECT 1 FROM rentals WHERE claim_name = $1', [claim])).rowCount) throw new HttpProblem(409, 'name_taken', 'The name was taken in the meantime', 'Download the backup and deploy it under another name.');
      }
      await this.insert(c, u, plan, { id: requestId, kind: r.kind, spec: r.spec, label: r.label, claim, periods: 1, from: { rental: id, exportId: copy?.backend_export_id ?? null } });
      await this.listings.move(c, id, requestId);
    });
    return requestId;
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
    const kind: Kind = plan.backend === 'linux-instances' ? 'linux' : plan.backend === 'game-lobbies' ? 'room' : input.kind === 'game' ? 'game' : 'website';
    const free = plan.period === 'week' && plan.display_tokens_per_period === 0;
    if (kind === 'game' && free) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'The Free plan is for websites only. Choose a paid plan for a game server.');
    const { spec, label, claim } = buildSpec(plan.backend, input,
      plan.backend === 'game-lobbies' ? { games: await this.games() } : plan.backend === 'linux-instances' ? { images: await this.images(), excluded: plan.excluded_images } : { autoUpdate: this.k.s.autoUpdate }, this.k.s.appsDomain);
    const env = FEATURES[plan.backend]!.env ? parseEnvLines(input.env) : {};
    const periods = this.count(input.periods, bookable({ ...plan, periods_planned: 0, periods_used: 0, run_first_period: 0 }), plan.period);

    const id = requestId;
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      if ((await c.query('SELECT 1 FROM rentals WHERE id = $1', [id])).rowCount) return;
      await this.mayStart(c, u.sub, { backend: plan.backend, resources: plan.resources, fresh: true, free });
      await this.takePlace(c, u.sub, plan.backend, free, free && plan.weekly_hours ? { freeHours: plan.weekly_hours } : {});
      if (claim && (await c.query('SELECT 1 FROM rentals WHERE claim_name = $1', [claim])).rowCount) throw new HttpProblem(409, 'name_taken', 'This name is taken', 'Choose another name.');
      await this.insert(c, u, plan, { id, kind, spec, label, claim, periods, hasEnv: Object.keys(env).length > 0 });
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
    const now = await this.owned(u, id);
    if (now.state === 'deleted') throw new HttpProblem(409, 'not_stopped', 'This rental cannot be started');
    if ((await this.exports.list(id))[0]?.state === 'running') throw new HttpProblem(409, 'copy_running', 'The backup is being created', 'Please try again in a few minutes.');
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      const r = await lockRental(c, id);
      if (!r || r.owner_sub !== u.sub) throw noRental();
      if (LIVE_STATES.includes(r.state)) return; // double click
      if (r.state !== 'stopped' && r.state !== 'failed' || r.delete_requested) throw new HttpProblem(409, 'not_stopped', 'This rental cannot be started');
      if (r.admin_locked) throw new HttpProblem(403, 'locked', 'Stopped by an administrator', 'Please contact the club. Your data is kept meanwhile.');
      if (await this.admin.isBlocked(u.sub, c)) throw new HttpProblem(403, 'person_blocked', 'Your account cannot rent services', 'An administrator blocked new rentals for your account. Please contact the club.');
      if (r.stop_reason === 'hours_used' && r.price_per_period > 0) throw new HttpProblem(409, 'hours_used', 'Session hours used up', 'Start a new paid session with "Change plan" to continue with your files.');
      const base = { ...r, periods_planned: r.periods_used, run_first_period: r.periods_used };
      const periods = this.count(periodsIn, bookable(base), r.period);
      await this.mayStart(c, u.sub, { backend: r.backend, resources: r.resources, fresh: false, free: r.period === 'week' && r.price_per_period === 0 });
      const free = r.period === 'week' && r.price_per_period === 0;
      await this.takePlace(c, u.sub, r.backend, free, free && r.weekly_hours ? { freeHours: r.weekly_hours } : {});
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

  // ------------------------------------------------------------------------------------------------------------------ pausing
  async pause(u: User, id: string): Promise<void> {
    await this.owned(u, id);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      if (r.paused_at) return;
      if (!pausable(r)) throw new HttpProblem(404, 'not_offered', 'Not offered for this kind of rental');
      if ((r.state !== 'active' && r.state !== 'expiring') || r.stop_requested_at || r.delete_requested) throw new HttpProblem(409, 'not_running', 'This instance is not running');
      await this.ask(() => this.lifecycle.pause(c, r, 'member', u.sub));
    });
  }

  /** Runs again, if hours and a place are left. Without a place the member waits in the queue: returns "queued". */
  async unpause(u: User, id: string): Promise<'started' | 'queued'> {
    await this.owned(u, id);
    try {
      await tx(this.k.lockPool, async (c) => {
        await this.memberLock(c, u.sub);
        const r = (await lockRental(c, id))!;
        if (!r.paused_at) return;
        if ((r.state !== 'active' && r.state !== 'expiring') || r.stop_requested_at || r.delete_requested) throw new HttpProblem(409, 'not_active', 'This rental has ended');
        if ((await this.hours.left(c, r)) === 0) throw new HttpProblem(409, 'hours_used', 'Weekly hours used', 'New hours are available on Monday.');
        await this.takePlace(c, u.sub, r.backend, !r.price_per_period, { paidAlready: true });
        const b = await this.ask(() => this.k.backends[r.backend].resume(id));
        const now = this.k.now();
        await updateRental(this.k, c, id, { paused_at: null, pause_reason: null, running_since: now, backend_state: b.state, message: b.message, backend_checked_at: null, next_check_at: now });
        await audit(this.k, c, u.sub, 'unpause', id);
      });
      return 'started';
    } catch (e) {
      if (!(e instanceof HttpProblem && e.code === 'full')) throw e;
      const r = await this.owned(u, id);
      await this.places.join(this.k.pool, { backend: r.backend, owner_sub: u.sub, owner_email: null, roles: u.roles, plan_id: r.plan_id, input: {}, label: r.label, rental_id: r.id, free: !r.price_per_period });
      return 'queued';
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ queue
  /** Waits for a place with this order. The values of variables cannot wait: they are not stored here. */
  async joinQueue(u: User, planSlug: string, input: Record<string, unknown>): Promise<void> {
    const plan = await this.plan(planSlug);
    if (plan.period !== 'week') throw new HttpProblem(404, 'unknown_plan', 'No such plan');
    if (Object.keys(parseEnvLines(input.env)).length) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'Environment variables are not stored while you wait. Leave them empty and add them when your service has started.');
    const free = plan.display_tokens_per_period === 0;
    const kind: Kind = plan.backend === 'linux-instances' ? 'linux' : input.kind === 'game' ? 'game' : 'website';
    if (kind === 'game' && free) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'The Free plan is for websites only.');
    const { spec, label, claim } = buildSpec(plan.backend, input, plan.backend === 'linux-instances' ? { images: await this.images(), excluded: plan.excluded_images } : { autoUpdate: this.k.s.autoUpdate }, this.k.s.appsDomain);
    // Only what the order needs, in the words of the form.
    const keep = Object.fromEntries(['app', 'src', 'git_url', 'git_ref', 'root_dir', 'docker_image', 'port', 'auto', 'image', 'ssh_public_key'].filter((k) => typeof input[k] === 'string' && input[k] !== '').map((k) => [k, input[k]]));
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      await this.mayStart(c, u.sub, { backend: plan.backend, resources: plan.resources, fresh: true, free });
      if (free && plan.weekly_hours && (await this.hours.freeLeft(c, u.sub, plan.weekly_hours)) <= 0) throw new HttpProblem(409, 'hours_used', 'Weekly free hours used', 'New hours are available on Monday. You can also choose a paid plan.');
      if (claim && (await c.query('SELECT 1 FROM rentals WHERE claim_name = $1', [claim])).rowCount) throw new HttpProblem(409, 'name_taken', 'This name is taken', 'Choose another name.');
      const id = await this.places.join(c, { backend: plan.backend, owner_sub: u.sub, owner_email: u.email ?? null, roles: u.roles, plan_id: plan.id, input: { ...keep, kind }, label: claim ?? label, rental_id: null, free });
      await audit(this.k, c, u.sub, 'queue_join', null, { entry: id, plan: plan.slug, image: spec.image });
    });
  }

  /** The member's turn has come: start what was ordered. */
  async startTurn(u: User, id: string): Promise<string> {
    const e = UUID.test(id) ? (await this.k.pool.query<QueueEntry & { slug: string }>('SELECT q.*, p.slug FROM queue_entries q JOIN plans p ON p.id = q.plan_id WHERE q.id = $1 AND q.owner_sub = $2', [id, u.sub])).rows[0] : undefined;
    if (!e) throw new HttpProblem(404, 'unknown_entry', 'No such place in the queue');
    if (e.state === 'done') return e.rental_id ?? e.id; // pressed twice
    if (e.state !== 'offered' || e.expires_at! <= this.k.now()) throw new HttpProblem(409, 'not_your_turn', 'It is not your turn', 'The place was offered to the next person. You may join the queue again.');
    if (e.rental_id) {
      await this.unpause(u, e.rental_id);
      return e.rental_id;
    }
    return (await this.rent(u, e.slug, e.input, e.id)).rental.id;
  }

  /** Gives free places to the people who wait, in order. Websites start by themselves; a Linux machine waits for its owner, because its hours would run. */
  async advanceQueue(): Promise<number> {
    let moved = 0;
    for (const backend of BACKENDS) {
      if (this.k.backends[backend].mode === 'off') continue;
      moved += await tx(this.k.lockPool, async (c) => {
        const open = (await c.query<QueueEntry & { slug: string }>(
          `SELECT q.*, p.slug FROM queue_entries q JOIN plans p ON p.id = q.plan_id WHERE q.backend = $1 AND q.state IN ('waiting', 'offered') ORDER BY q.seq LIMIT 200`, [backend])).rows;
        if (!open.length) return 0;
        await this.places.lock(c, backend);
        const now = this.k.now();
        let n = 0;
        for (const e of open.filter((x) => x.state === 'offered' && x.expires_at! <= now)) {
          await this.places.finish(c, e.id, 'missed', 'Your place was offered to the next person after 15 minutes.');
          n++;
        }
        const paused = (await c.query<{ allowed_subs: string[] }>('SELECT allowed_subs FROM controls WHERE paused AND scope = ANY($1)', [['*', backend]])).rows;
        if (this.k.s.rentalsPaused) return n;
        const load = await this.places.load(backend, c);
        if (load.total === undefined && !(await this.places.mayOfferAgain(c, backend))) return n;
        for (const e of open.filter((x) => x.state === 'waiting')) {
          if (paused.some((p) => !p.allowed_subs.includes(e.owner_sub))) continue;
          const room = this.places.room(load, e.free, true);
          if (room === 'full' && load.state === 'full') break;
          // A paused machine is paid already, so a busy server does not hold it back.
          if (room !== 'yes' && !(room === 'busy' && e.rental_id)) continue;
          const changed = await c.query(`UPDATE queue_entries SET state = 'offered', offered_at = $2, expires_at = $3, updated_at = $2 WHERE id = $1 AND state = 'waiting'`, [e.id, now, new Date(now.getTime() + TURN_MINUTES * 60_000)]);
          if (!changed.rowCount) continue;
          if (backend === 'linux-instances') await emitNotice(this.k, c, { id: e.rental_id ?? e.id, owner_sub: e.owner_sub, backend, plan_slug: e.slug }, 'requested', 'queue_turn');
          n++;
          load.used++;
          // Without a number we cannot count along: one at a time, and look again.
          if (load.total === undefined) break;
          if (load.used >= load.total) break;
        }
        return n;
      });
    }
    // Outside the transaction: this asks the ledger. The id is fixed, so another pass or another copy cannot start it twice.
    const starts = (await this.k.pool.query<QueueEntry & { slug: string }>(`SELECT q.*, p.slug FROM queue_entries q JOIN plans p ON p.id = q.plan_id WHERE q.state = 'offered' AND q.backend = 'hosting' ORDER BY q.seq LIMIT 20`)).rows;
    for (const e of starts) {
      try {
        await this.rent({ sub: e.owner_sub, email: e.owner_email, roles: e.roles }, e.slug, e.input, e.id);
        moved++;
      } catch (err) {
        if (err instanceof HttpProblem && err.status < 500) {
          await this.places.finish(this.k.pool, e.id, 'failed', `${err.title}. ${err.detail ?? ''}`.trim());
          moved++;
        } else this.k.log.warn({ entry: e.id, err: (err as Error).message }, 'queued order could not start yet');
      }
    }
    return moved;
  }

  /** About when somebody at this position gets a Linux place: when the running ones have used their hours or their term. */
  async expectedAt(position: number): Promise<Date | undefined> {
    const { rows } = await this.k.pool.query<Rental>(`${RENTAL_SELECT} WHERE r.backend = 'linux-instances' AND r.state IN ('active', 'expiring') AND r.paused_at IS NULL`);
    const ends = await Promise.all(rows.map(async (r) => {
      const left = await this.hours.left(this.k.pool, r);
      return Math.min(r.active_until?.getTime() ?? Infinity, left === undefined ? Infinity : this.k.now().getTime() + left * 1000);
    }));
    const at = ends.sort((a, b) => a - b)[position];
    return at !== undefined && Number.isFinite(at) ? new Date(at) : undefined;
  }

  // ------------------------------------------------------------------------------------------------------------------ terms
  /** Paid Linux sessions with an hour cap are re-buyable after ending, not extendable/renewable. */
  renewable(r: Rental): boolean {
    if (r.backend === 'linux-instances' && r.price_per_period > 0 && r.weekly_hours) return false;
    return r.period === 'week' && (r.state === 'active' || r.state === 'expiring') && !r.stop_requested_at && !r.delete_requested && r.periods_used >= r.periods_planned
      && !!r.active_until && this.k.now() >= lastPart(r, r.active_until, this.k.s.expiringFraction);
  }

  /**
   * Change a Linux rental's plan while keeping its container and files:
   * - Running session: upgrades to a higher paid plan by holding the difference, resizing the backend, then settling.
   * - Stopped/ended session (incl. hours_used): checks capacity, holds tokens, updates the backend, then starts a fresh paid session with fresh hours.
   * Anything failing releases the hold and leaves the old plan untouched. The same request_id never charges twice.
   */
  async changePlan(u: User, id: string, planSlug: string, requestId: string): Promise<void> {
    if (!UUID.test(requestId)) throw new HttpProblem(400, 'invalid_request', 'Please reload the page and try again');
    const plan = await this.plan(planSlug);
    if (plan.backend !== 'linux-instances' || plan.period !== 'week' || !plan.display_tokens_per_period) {
      throw new HttpProblem(400, 'invalid_request', 'Choose a paid Linux plan', 'You can move to any paid Linux plan and keep your files.');
    }
    const owned = await this.owned(u, id);
    if ((await this.exports.list(owned.id))[0]?.state === 'running') throw new HttpProblem(409, 'copy_running', 'The backup is being created', 'Please try again in a few minutes.');
    await tx(this.k.lockPool, async (c) => {
      await this.memberLock(c, u.sub);
      const r = await lockRental(c, id);
      if (!r || r.owner_sub !== u.sub) throw noRental();
      // Double click / retry with the same request_id never charges or changes twice.
      const done = await c.query(`SELECT 1 FROM audit_log WHERE rental_id = $1 AND action = 'plan_changed' AND detail->>'request_id' = $2`, [id, requestId]);
      if (done.rowCount) return;
      if (r.kind !== 'linux' || r.state === 'deleted' || r.delete_requested) throw new HttpProblem(409, 'not_offered', 'Plan cannot be changed for this rental');
      if (r.admin_locked) throw new HttpProblem(403, 'locked', 'Stopped by an administrator', 'Please contact the club. Your data is kept meanwhile.');
      if (await this.admin.isBlocked(u.sub, c)) throw new HttpProblem(403, 'person_blocked', 'Your account cannot rent services', 'An administrator blocked new rentals for your account. Please contact the club.');
      const live = LIVE_STATES.includes(r.state);
      if (live && plan.display_tokens_per_period <= r.price_per_period) {
        throw new HttpProblem(400, 'invalid_request', 'Choose a higher plan', 'Running sessions can only be upgraded to a higher plan. Wait for this session to end to restart on the same or smaller plan.');
      }
      if (!live && r.state !== 'stopped') throw new HttpProblem(409, 'not_stopped', 'This rental cannot change plans right now');
      if (r.spec.image && plan.excluded_images.includes(String(r.spec.image))) {
        throw new HttpProblem(400, 'invalid_request', 'System not offered on this plan', 'Choose another plan for this operating system.');
      }
      // Resource limit check using the new plan's resources in place of this rental's old ones.
      const limits = await this.limits(c);
      const t = (await c.query<{ cpu: number; mem: number; disk: number }>(
        `SELECT coalesce(sum((res.v->>'cpu_millicores')::int) FILTER (WHERE r.state = ANY($2) AND r.id <> $3), 0)::int AS cpu,
                coalesce(sum((res.v->>'memory_mib')::int) FILTER (WHERE r.state = ANY($2) AND r.id <> $3), 0)::int AS mem,
                coalesce(sum((res.v->>'storage_gib')::int) FILTER (WHERE r.state <> 'deleted' AND r.id <> $3), 0)::int AS disk
           FROM rentals r JOIN plans p ON p.id = r.plan_id CROSS JOIN LATERAL (SELECT coalesce(r.resources, p.resources) AS v) res WHERE r.owner_sub = $1`,
        [u.sub, LIVE_STATES, id])).rows[0]!;
      const w = plan.resources;
      if (t.cpu + w.cpu_millicores > limits.cpuMillicores || t.mem + w.memory_mib > limits.memoryMib) {
        throw new HttpProblem(409, 'limit_reached', 'Resource limit reached', `All your running rentals together can use at most ${limits.cpuMillicores / 1000} CPUs and ${limits.memoryMib / 1024} GiB of memory.`);
      }
      if (t.disk + w.storage_gib > limits.storageGib) {
        throw new HttpProblem(409, 'limit_reached', 'Storage limit reached', `You are using ${t.disk} of ${limits.storageGib} GiB (stopped/ended rentals count too), and this plan needs ${w.storage_gib} GiB.`);
      }
      const exempt = this.isExempt(u);
      const chargeUnits = live ? Math.max(0, plan.units_per_period - r.units_per_period) : plan.units_per_period;
      const now = this.k.now();
      const target = { id, owner_sub: u.sub, ledger_reason: plan.ledger_reason };
      const putPlan = () => this.k.backends[r.backend].put(id, { owner_sub: r.owner_sub, plan: plan.resources, spec: r.spec });
      const putProblem = (e: unknown) => (e instanceof BackendError ? backendProblem(e) : new HttpProblem(503, 'backend_unavailable', 'Could not resize right now', (e as Error).message || 'Please try again in a moment.'));
      const revertPlan = () => this.k.backends[r.backend].put(id, { owner_sub: r.owner_sub, plan: r.resources, spec: r.spec }).catch(() => undefined);

      if (!live) {
        // 1. Check capacity and claim a place BEFORE holding any tokens.
        await this.takePlace(c, u.sub, r.backend, false);
        // 2. Hold tokens for the new period (exempt roles return free: true with no ledger call).
        const nextN = ((await this.billing.current(c, id))?.n ?? 0) + 1;
        const who = { ...target, units_per_period: chargeUnits, token_exempt: exempt, period: plan.period, plan_name: `Linux, ${plan.name}` };
        const h = await this.billing.hold(who, nextN).catch((e: unknown) => { throw e instanceof LedgerError ? ledgerProblem(e) : e; });
        // 3. Resize the machine BEFORE writing the new plan or resetting hours. Never ignore put() failure.
        try {
          await putPlan();
        } catch (e) {
          await this.billing.abandon(who, h);
          throw putProblem(e);
        }
        // 4. Commit rental update, fresh hours, and held period (lifecycle settles once running, or releases on failure).
        try {
          await this.hours.reset(c, id);
          await updateRental(this.k, c, id, {
            plan_id: plan.id, resources: plan.resources,
            price_per_period: plan.display_tokens_per_period, units_per_period: plan.units_per_period,
            weekly_hours: plan.weekly_hours, token_exempt: h.free,
          });
          const updated = (await lockRental(c, id))!;
          await this.billing.store(c, id, h);
          await setState(this.k, c, updated, 'requested', 'plan_changed', {
            pending_op: r.started_at ? 'resume' : 'create', periods_planned: r.periods_used + 1,
            provision_started_at: now, next_check_at: now, delete_after: null, stop_reason: null, stopped_by: null,
            stopped_at: null, stop_requested_at: null, stop_request: null, message: 'Starting on the new plan with your files.',
          });
          await audit(this.k, c, u.sub, 'plan_changed', id, { request_id: requestId, plan: plan.slug, live, chargeUnits, exempt: h.free });
        } catch (e) {
          await revertPlan();
          await this.billing.abandon(who, h);
          throw e;
        }
      } else {
        // Live upgrade: HOLD difference -> resize backend -> SETTLE. Anything fails -> RELEASE + keep old plan.
        const keyPrefix = `rental:${id}:plan:${requestId}`;
        const h = exempt || chargeUnits <= 0
          ? { holdId: null, free: true }
          : await this.billing.holdExtra(target, chargeUnits, keyPrefix, `Upgrade to Linux ${plan.name}`).catch((e: unknown) => { throw e instanceof LedgerError ? ledgerProblem(e) : e; });
        try {
          await putPlan();
        } catch (e) {
          await this.billing.releaseExtra(target, h.holdId, chargeUnits, keyPrefix);
          throw putProblem(e);
        }
        try {
          if (h.holdId) await this.billing.settleExtra(target, h.holdId, chargeUnits, keyPrefix);
        } catch (e) {
          await revertPlan();
          await this.billing.releaseExtra(target, h.holdId, chargeUnits, keyPrefix);
          throw e instanceof LedgerError ? ledgerProblem(e) : e;
        }
        await updateRental(this.k, c, id, {
          plan_id: plan.id, resources: plan.resources,
          price_per_period: plan.display_tokens_per_period, units_per_period: plan.units_per_period,
          weekly_hours: plan.weekly_hours, token_exempt: h.free && exempt, message: `Upgraded to ${plan.name}. Your files are kept.`,
        });
        await audit(this.k, c, u.sub, 'plan_changed', id, { request_id: requestId, plan: plan.slug, live, chargeUnits, exempt: h.free });
      }
    });
  }

  /** One more week. Its tokens are charged when it begins. */
  async renew(u: User, id: string, requestId: string): Promise<void> {
    const r = await this.owned(u, id);
    if (r.period !== 'week') throw new HttpProblem(409, 'not_offered', 'This rental is extended, not renewed');
    if (r.periods_planned > r.periods_used) return; // renewed already
    if (!this.renewable(r)) throw new HttpProblem(409, 'too_early', 'Renewal is not possible yet', 'A service can be renewed on the last day of its term.');
    const balance = r.token_exempt || !r.price_per_period ? undefined : await this.balance(u);
    if (balance !== undefined && balance < r.price_per_period) throw new HttpProblem(409, 'insufficient_funds', 'Not enough tokens', `The next week costs ${r.price_per_period}, and you have ${balance}.`);
    await this.extend(u, id, 1, requestId);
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
      if (r.state === 'deleted' && r.kept_until) {
        await updateRental(this.k, c, id, { purge_copy: true, message: 'Being deleted.' });
        await audit(this.k, c, u.sub, 'delete_requested', id, { copies: true });
        return;
      }
      if (r.state === 'deleted' || r.delete_requested) return;
      if (r.admin_locked || r.stop_request?.lock) throw new HttpProblem(403, 'locked', 'Stopped by an administrator', 'Please contact the club.');
      const stop: Partial<Rental> = LIVE_STATES.includes(r.state) && !r.stop_requested_at
        ? { stop_requested_at: now, stop_request: { by: 'member', actor: u.sub, reason: 'deleted_by_member', lock: false } } : {};
      await updateRental(this.k, c, id, { ...stop, delete_requested: true, delete_requested_at: now, message: 'Being deleted.', next_check_at: now });
      await audit(this.k, c, u.sub, 'delete_requested', id);
    });
    await this.lifecycle.step(id); // stop
    await this.lifecycle.step(id); // delete
    await this.lifecycle.purge();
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
    await this.ask(() => this.k.backends[r.backend].rebuild(id));
    this.looks.delete(id);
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
    const source: Record<string, unknown> = input.src === 'image' ? parseImage(input) : { ...parseSource(input), port: 8080 };
    await this.tool(u, id, 'source', true);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      const { git_ref: _ref, root_dir: _dir, git_url: _url, image: _image, port: _port, auto_update: auto, ...rest } = r.spec;
      // Following a repository goes on with another one; an image has none.
      const spec = { ...rest, ...source, ...(source.git_url && typeof auto === 'boolean' ? { auto_update: auto } : {}) };
      await this.ask(() => this.k.backends[r.backend].put(id, { owner_sub: r.owner_sub, plan: r.resources, spec }));
      await updateRental(this.k, c, id, { spec, backend_checked_at: null });
      await audit(this.k, c, u.sub, 'source', id, source);
    });
  }

  /** Hosting looks for new commits, or waits for "Update now". */
  async autoUpdate(u: User, id: string, on: boolean): Promise<void> {
    await this.tool(u, id, 'source', true);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      // Just ordered: our own look comes in a moment, the page has asked already.
      const info = r.update_info ?? await this.updateNow(r);
      if (!r.spec.git_url || !info) throw new HttpProblem(409, 'not_offered', 'Not offered for this service', 'Only services from a repository can be updated automatically.');
      await this.ask(() => this.k.backends[r.backend].setAutoUpdate(id, on));
      await updateRental(this.k, c, id, { spec: { ...r.spec, auto_update: on }, update_info: { ...info, auto: on } });
      await audit(this.k, c, u.sub, on ? 'auto_update_on' : 'auto_update_off', id);
    });
    this.looks.delete(id);
  }

  private looks = new Map<string, { at: number; answer: Promise<UpdateInfo | null> }>();
  /** How an update goes on, for a page that is open right now. Asked at most every 4 seconds; without an answer the last one we have counts. */
  async updateNow(r: Rental): Promise<UpdateInfo | null> {
    if (r.backend !== 'hosting' || !['provisioning', 'active', 'expiring'].includes(r.state)) return r.update_info;
    const now = Date.now();
    const had = this.looks.get(r.id);
    if (had && now - had.at < 4000) return had.answer;
    if (this.looks.size > 2000) this.looks.clear();
    const quick = new Promise<null>((ok) => { setTimeout(() => ok(null), 3000).unref(); });
    const answer = Promise.race([this.k.backends[r.backend].get(r.id).then((b) => b.update ?? null), quick]).then((x) => x ?? r.update_info, () => r.update_info);
    this.looks.set(r.id, { at: now, answer });
    return answer;
  }

  /** Another key for the machine. Keys the member added by hand stay. */
  async changeSshKey(u: User, id: string, raw: unknown): Promise<void> {
    const now = await this.owned(u, id);
    if (now.kind !== 'linux') throw new HttpProblem(404, 'not_offered', 'Not offered for this kind of rental');
    const key = parseSshKey(typeof raw === 'string' ? raw.trim() : '');
    if ('error' in key) throw new HttpProblem(400, 'invalid_request', 'Please check the key', key.error);
    await tx(this.k.lockPool, async (c) => {
      const r = (await lockRental(c, id))!;
      if ((r.state !== 'active' && r.state !== 'expiring') || r.stop_requested_at || r.delete_requested) throw new HttpProblem(409, 'not_running', 'This instance is not running');
      if (r.paused_at) throw new HttpProblem(409, 'paused', 'Resume the instance first', 'The key can be changed only while it runs.');
      try {
        await this.k.backends[r.backend].setSshKey(id, key.key);
      } catch (e) {
        if (e instanceof BackendError && (e.status === 404 || e.status === 405) && e.code !== 'unknown_rental') throw new HttpProblem(503, 'not_offered_yet', 'The key cannot be changed at the moment', 'The Linux platform does not support it yet.');
        throw backendProblem(e);
      }
      await updateRental(this.k, c, id, { spec: { ...r.spec, ssh_public_key: key.key } });
      await audit(this.k, c, u.sub, 'ssh_key', id, { type: key.key.split(' ')[0] });
    });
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
      if (r.period === 'week' && (await this.exports.nextAt(id, u.sub))) throw new HttpProblem(429, 'once_a_day', 'One archive a day', 'An archive of this service was created in the last 24 hours. Use that one, or try again tomorrow.');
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
    await this.k.pool.query(`UPDATE rentals SET purge_copy = true, stop_reason = 'account_closed' WHERE owner_sub = $1 AND state = 'deleted' AND kept_until IS NOT NULL`, [sub]);
    await this.listings.forget(sub);
    await this.k.pool.query('DELETE FROM queue_entries WHERE owner_sub = $1', [sub]);
    await this.k.pool.query('DELETE FROM running_hours WHERE owner_sub = $1', [sub]);
    await this.k.pool.query('DELETE FROM blocked_people WHERE owner_sub = $1', [sub]);
    await this.k.pool.query('DELETE FROM sessions WHERE sub = $1', [sub]);
    await this.k.pool.query('UPDATE controls SET allowed_subs = array_remove(allowed_subs, $1) WHERE $1 = ANY(allowed_subs)', [sub]);
    await audit(this.k, this.k.pool, 'system', 'account_closed', null, { owner_sub: sub, rentals: rows.length });
    return rows.length;
  }
}
