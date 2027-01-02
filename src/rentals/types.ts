import type { Counter } from 'prom-client';
import type { Backend, Endpoint, PlanObject, UpdateInfo } from '../backends/types.js';
import type { BackendName } from '../config.js';
import type { Db, Q } from '../db.js';
import type { Ledger } from '../ledger/client.js';

export type RentalState = 'requested' | 'provisioning' | 'active' | 'expiring' | 'stopped' | 'failed' | 'deleted';
/** Uses compute, or is about to. */
export const LIVE_STATES: RentalState[] = ['requested', 'provisioning', 'active', 'expiring'];
export const ALL_STATES: RentalState[] = [...LIVE_STATES, 'stopped', 'failed', 'deleted'];
export const PERIOD_SECONDS = { hour: 3600, day: 86_400, week: 604_800 } as const;
export type Period = keyof typeof PERIOD_SECONDS;
/** What the member rented it as. For the platform a website and a game server are the same. */
export type Kind = 'website' | 'game' | 'linux' | 'room';
export const DAY_MS = 86_400_000;
/** "No next check": rentals an admin locked wait for the admin. */
export const NEVER = new Date('9999-01-01T00:00:00Z');
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface Plan {
  id: string; slug: string; backend: BackendName; name: string; description: string; resources: PlanObject;
  period: Period; ledger_reason: string; units_per_period: number; display_tokens_per_period: number; max_periods: number;
  /** Linux: running hours in one calendar week. */
  weekly_hours: number | null; excluded_images: string[];
  active: boolean; sort_order: number;
}

export interface StopRequest {
  by: 'member' | 'admin' | 'system';
  actor: string;
  reason: string;
  /** The member may not start it again. */
  lock: boolean;
}

export interface Rental {
  id: string; owner_sub: string; owner_email: string | null; plan_id: string; backend: BackendName; label: string;
  spec: Record<string, unknown>; state: RentalState; token_exempt: boolean; active_until: Date | null; backend_state: string | null;
  endpoints: Endpoint[] | null; message: string | null; stop_reason: string | null; stopped_by: string | null; next_check_at: Date;
  created_at: Date; updated_at: Date;
  periods_planned: number; periods_used: number; run_first_period: number; pending_op: 'create' | 'resume';
  provision_started_at: Date | null; started_at: Date | null; stopped_at: Date | null; grace_until: Date | null; delete_after: Date | null;
  delete_requested: boolean; deleted_at: Date | null; unbilled_seconds: number; backend_checked_at: Date | null;
  stop_requested_at: Date | null; stop_request: StopRequest | null; admin_locked: boolean; restricted?: { kind: string; since: string; facts?: Record<string, unknown> } | null; env_names: string[]; claim_name: string | null;
  deletion_notices: number; backend_failed_at: Date | null; delete_requested_at: Date | null;
  kind: Kind; weekly_hours: number | null;
  kept_until: Date | null; purge_copy: boolean; restore_from: string | null; restored_rental: string | null;
  update_info: UpdateInfo | null; update_notified: string | null;
  paused_at: Date | null; pause_reason: 'member' | 'hours' | 'idle' | null; running_since: Date | null; hours_week: Date | null; hours_notices: number;
  // the terms agreed when renting
  period: Period; units_per_period: number; price_per_period: number; ledger_reason: string; max_periods: number; resources: PlanObject;
  plan_name: string; plan_slug: string;
}

export interface BillingPeriod {
  id: string; rental_id: string; n: number; units: number; state: 'held' | 'free' | 'closing' | 'settled' | 'released' | 'written_off';
  hold_id: string | null; hold_expires_at: Date | null; started_at: Date | null; ends_at: Date | null; closed_at: Date | null;
  seconds_billed: number | null; quantity: number | null; attempts: number;
}

export interface User {
  sub: string;
  email?: string | null;
  roles: string[];
}

export interface Settings {
  tokenExemptRoles: string[];
  limits: { maxActivePerUser: number; maxCreatesPerHour: number; cpuMillicores: number; memoryMib: number; storageGib: number; reportsPerHour: number };
  expiringFraction: number;
  graceFraction: number;
  provisionTimeoutSeconds: number;
  rentalsPaused: boolean;
  /** Kept after the end of a term, and how long a last copy can be used. */
  stoppedKeepDays: number;
  failedKeepDays: number;
  autoExport: boolean;
  /** Platforms that can fill a new rental from a copy. Elsewhere a copy can only be downloaded. */
  restoreBackends: string[];
  usageKeepDays: number;
  envName: string;
  exportsBucket: string;
  /** The time zone whose Monday starts a new week of running hours. */
  weekTz: string;
  /** Student sites are at <name>.<appsDomain>; the same value as in hosting. */
  appsDomain: string;
  /** Base domains belonging to this platform (e.g. crispr.homes). External website links may not point here except under appsDomain. */
  ownDomains?: string[];
  /** Listing upload storage quotas (defaults: 1 GiB per person, 40 GiB total). */
  uploadsUserBytes?: number;
  uploadsTotalBytes?: number;
  /** Hosting can follow a repository by itself. */
  autoUpdate: boolean;
}

export interface Log {
  warn(o: object, m: string): void;
  info(o: object, m: string): void;
  error(o: object, m: string): void;
}

/** What every part of the core works with. */
export interface Core {
  pool: Db;
  /**
   * Transactions that hold a rental's row lock while a ledger or backend answers. Kept apart from `pool`, which they use for their
   * side writes: with one pool, enough of them at once would wait for each other's connections for ever.
   */
  lockPool: Db;
  ledger: Ledger;
  backends: Record<BackendName, Backend>;
  s: Settings;
  now: () => Date;
  log: Log;
  transitions: Counter;
  ledgerCalls: Counter;
}

export const RENTAL_SELECT = `SELECT r.*, r.unbilled_seconds::float8 AS unbilled_seconds, p.name AS plan_name, p.slug AS plan_slug,
  coalesce(r.period, p.period) AS period, coalesce(r.units_per_period, p.units_per_period) AS units_per_period,
  coalesce(r.price_per_period, p.display_tokens_per_period) AS price_per_period, coalesce(r.ledger_reason, p.ledger_reason) AS ledger_reason,
  coalesce(r.max_periods, p.max_periods) AS max_periods, coalesce(r.resources, p.resources) AS resources
  FROM rentals r JOIN plans p ON p.id = r.plan_id`;

export async function lockRental(c: Q, id: string, skipLocked = false): Promise<Rental | undefined> {
  return (await c.query<Rental>(`${RENTAL_SELECT} WHERE r.id = $1 FOR UPDATE OF r${skipLocked ? ' SKIP LOCKED' : ''}`, [id])).rows[0];
}

export const periodSeconds = (r: { period: Period }): number => PERIOD_SECONDS[r.period];

/** How many more periods the member may book from here. A plan with a maximum run time also counts what this run already used. */
export function bookable(r: Pick<Rental, 'max_periods' | 'periods_planned' | 'periods_used' | 'run_first_period' | 'period' | 'resources'>): number {
  const ahead = r.max_periods - (r.periods_planned - r.periods_used);
  const cap = r.resources.max_runtime_seconds;
  if (!cap) return Math.max(0, ahead);
  return Math.max(0, Math.min(ahead, Math.floor(cap / PERIOD_SECONDS[r.period]) - (r.periods_planned - r.run_first_period)));
}

/** Writes columns of one rental. Column names come from this code only, never from input. */
export async function updateRental(k: Core, c: Q, id: string, fields: Partial<Rental>): Promise<void> {
  const cols: Record<string, unknown> = { ...fields, updated_at: k.now() };
  // node-postgres would turn a JavaScript array into a PostgreSQL array; these two columns are jsonb.
  for (const j of ['endpoints', 'stop_request', 'spec', 'update_info', 'resources', 'restricted']) if (cols[j]) cols[j] = JSON.stringify(cols[j]);
  const keys = Object.keys(cols);
  await c.query(`UPDATE rentals SET ${keys.map((key, i) => `${key} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...keys.map((key) => cols[key])]);
}

export async function audit(k: Core, q: Q, actor: string, action: string, rentalId: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  await q.query('INSERT INTO audit_log (actor_sub, action, rental_id, detail, created_at) VALUES ($1, $2, $3, $4, $5)', [actor, action, rentalId, detail, k.now()]);
}
