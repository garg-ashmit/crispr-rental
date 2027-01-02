import { type Q, tx } from '../db.js';
import { BACKENDS } from '../config.js';
import { HttpProblem } from '../problem.js';
import type { Lifecycle } from './lifecycle.js';
import { type Problem, problems, problemSummary } from './problems.js';
import { type Core, type Plan, type Rental, type StopRequest, type User, LIVE_STATES, NEVER, RENTAL_SELECT, UUID, audit, lockRental, updateRental } from './types.js';

export const ABUSE_CATEGORIES = ['phishing', 'malware', 'harassment', 'copyright', 'mining', 'spam', 'other'] as const;

export interface AbuseReport {
  id: string; rental_id: string | null; target: string; category: string; detail: string; reporter_sub: string | null; state: 'open' | 'resolved' | 'dismissed';
  handled_by: string | null; resolution: string | null; handled_at: Date | null; created_at: Date; rental_label?: string | null; rental_state?: string | null; owner_sub?: string | null;
}
export interface Control { scope: string; paused: boolean; reason: string; allowed_subs: string[]; updated_by: string; updated_at: Date }

const why = (s: string) => {
  const t = s.trim().slice(0, 300);
  if (!t) throw new HttpProblem(400, 'invalid_request', 'A reason is required', 'It is written to the audit log.');
  return t;
};
const whole = (v: unknown, name: string, min: number, max: number): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max || !['number', 'string'].includes(typeof v) || v === '') throw new HttpProblem(400, 'invalid_request', 'Please check the form', `${name} must be a whole number from ${min} to ${max}.`);
  return n;
};

/** Admin actions (role admin and a second factor, checked by the web layer). Everything is written to the audit log. */
export class Admin {
  constructor(private k: Core, private lifecycle: Lifecycle) {}

  // ------------------------------------------------------------------------------------------------------------------ stop and unlock
  /** Records the stop and tries it at once. An admin stop replaces a member's stop, never the other way round. */
  async requestStop(id: string, q: StopRequest): Promise<void> {
    const hit = await tx(this.k.lockPool, async (c) => {
      const r = await lockRental(c, id);
      if (!r) throw new HttpProblem(404, 'unknown_rental', 'No such rental');
      if (!LIVE_STATES.includes(r.state)) {
        if (q.by !== 'admin' || r.state === 'deleted') throw new HttpProblem(409, 'not_running', 'This rental is not running');
        // Already stopped: only take away the member's right to start it again.
        await updateRental(this.k, c, id, { admin_locked: true, stop_reason: q.reason, stopped_by: q.actor, delete_after: null, delete_requested: false, next_check_at: r.backend_state === 'unknown' ? this.k.now() : NEVER });
        await audit(this.k, c, q.actor, 'admin_lock', id, { reason: q.reason });
        return false;
      }
      if (!r.stop_requested_at || q.by === 'admin') {
        await updateRental(this.k, c, id, {
          stop_requested_at: r.stop_requested_at ?? this.k.now(), stop_request: q, message: 'Stopping.', next_check_at: this.k.now(), ...(q.by === 'admin' ? { delete_requested: false } : {}),
        });
      }
      return true;
    });
    if (hit) await this.lifecycle.step(id);
  }

  async stop(admin: User, id: string, reason: string): Promise<void> {
    return this.requestStop(id, { by: 'admin', actor: admin.sub, reason: `admin: ${why(reason)}`, lock: true });
  }

  /** Kill switch for one member, one platform or everything. One statement, so it also works when a platform is down. */
  private async stopWhere(admin: User, reason: string, column: 'owner_sub' | 'backend' | undefined, value?: string): Promise<number> {
    const q: StopRequest = { by: 'admin', actor: admin.sub, reason: `admin: ${why(reason)}`, lock: true };
    const { rows } = await this.k.pool.query<{ id: string }>(
      `UPDATE rentals SET stop_requested_at = coalesce(stop_requested_at, $1), stop_request = $2, delete_requested = false, message = 'Stopping.', next_check_at = $1, updated_at = $1
        WHERE state = ANY($3) ${column ? `AND ${column} = $4` : ''} RETURNING id`, [this.k.now(), JSON.stringify(q), LIVE_STATES, ...(column ? [value] : [])]);
    // The engine carries them out; start with some at once so that a small stop is immediate.
    for (const { id } of rows.slice(0, 20)) await this.lifecycle.step(id).catch((e: unknown) => this.k.log.warn({ rental_id: id, err: (e as Error).message }, 'stop will be retried'));
    return rows.length;
  }

  async stopUser(admin: User, sub: string, reason: string): Promise<number> {
    const n = await this.stopWhere(admin, reason, 'owner_sub', sub);
    await audit(this.k, this.k.pool, admin.sub, 'admin_stop_user', null, { owner_sub: sub, reason: why(reason), rentals: n });
    return n;
  }

  /** Pause or open a platform (or "*": everything). With `stopAll` the running rentals are stopped too. */
  async control(admin: User, scope: string, paused: boolean, reason: string, stopAll = false): Promise<number> {
    if (scope !== '*' && !(BACKENDS as string[]).includes(scope)) throw new HttpProblem(400, 'invalid_request', 'Unknown platform');
    const text = paused ? why(reason) : reason.trim().slice(0, 300);
    await this.k.pool.query(`UPDATE controls SET paused = $2, reason = $3, updated_by = $4, updated_at = $5,
      allowed_subs = CASE WHEN $6 THEN allowed_subs ELSE '{}' END WHERE scope = $1`, [scope, paused, paused ? text : '', admin.sub, this.k.now(), paused && !stopAll]);
    await audit(this.k, this.k.pool, admin.sub, paused ? 'pause' : 'unpause', null, { scope, reason: text, stop_all: paused && stopAll });
    if (!paused || !stopAll) return 0;
    return this.stopWhere(admin, text, scope === '*' ? undefined : 'backend', scope);
  }

  /** Who may rent although `scope` is paused, for example to test alone. The list ends with the pause. */
  async allowWhilePaused(admin: User, scope: string, raw: string): Promise<void> {
    const subs = [...new Set(raw.toLowerCase().split(/[\s,;]+/).filter(Boolean))].sort();
    const wrong = subs.find((s) => !UUID.test(s));
    if (wrong) throw new HttpProblem(400, 'invalid_request', 'Please check the list', `"${wrong.slice(0, 60)}" is not a user id. A user id looks like 01234567-89ab-cdef-0123-456789abcdef.`);
    if (subs.length > 50) throw new HttpProblem(400, 'invalid_request', 'Please check the list', 'At most 50 people.');
    await tx(this.k.lockPool, async (c) => {
      const now = (await c.query<Control>('SELECT * FROM controls WHERE scope = $1 FOR UPDATE', [scope])).rows[0];
      if (!now) throw new HttpProblem(400, 'invalid_request', 'Unknown platform');
      if (!now.paused) throw new HttpProblem(409, 'not_paused', 'This is not paused', 'Everybody may rent at the moment, so there is no list.');
      await c.query('UPDATE controls SET allowed_subs = $2 WHERE scope = $1', [scope, subs]);
      await audit(this.k, c, admin.sub, 'pause_allow', null, { scope, added: subs.filter((s) => !now.allowed_subs.includes(s)), removed: now.allowed_subs.filter((s) => !subs.includes(s)) });
    });
  }

  async controls(): Promise<Control[]> {
    return (await this.k.pool.query<Control>('SELECT scope, paused, reason, allowed_subs, updated_by, updated_at FROM controls ORDER BY scope')).rows;
  }

  /** The member may start (or delete) it again; the normal time until deletion begins now. */
  async unlock(admin: User, id: string): Promise<void> {
    await tx(this.k.lockPool, async (c) => {
      const r = UUID.test(id) ? await lockRental(c, id) : undefined;
      if (!r) throw new HttpProblem(404, 'unknown_rental', 'No such rental');
      if (!r.admin_locked) return;
      const keep = new Date(this.k.now().getTime() + this.k.s.stoppedKeepDays * 86_400_000);
      await updateRental(this.k, c, id, { admin_locked: false, restricted: null, delete_after: keep, stopped_at: this.k.now(), deletion_notices: 0, next_check_at: this.k.now() });
      await audit(this.k, c, admin.sub, 'admin_unlock', id);
    });
  }

  // ------------------------------------------------------------------------------------------------------------------ blocked people
  async isBlocked(sub: string, q: Q = this.k.pool): Promise<boolean> {
    return !!(await q.query('SELECT 1 FROM blocked_people WHERE owner_sub = $1', [sub])).rowCount;
  }

  async blockedPeople(): Promise<{ owner_sub: string; reason: string; blocked_by: string; created_at: Date }[]> {
    return (await this.k.pool.query('SELECT owner_sub, reason, blocked_by, created_at FROM blocked_people ORDER BY created_at DESC LIMIT 200')).rows;
  }

  async blockPerson(admin: User, sub: string, reason: string): Promise<void> {
    if (!UUID.test(sub)) throw new HttpProblem(400, 'invalid_request', 'Invalid user id');
    const text = why(reason);
    await tx(this.k.lockPool, async (c) => {
      await c.query(
        `INSERT INTO blocked_people (owner_sub, reason, blocked_by, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner_sub) DO UPDATE SET reason = $2, blocked_by = $3, created_at = $4`,
        [sub, text, admin.sub, this.k.now()],
      );
      await audit(this.k, c, admin.sub, 'admin_block_person', null, { owner_sub: sub, reason: text });
    });
  }

  async unblockPerson(admin: User, sub: string): Promise<void> {
    if (!UUID.test(sub)) throw new HttpProblem(400, 'invalid_request', 'Invalid user id');
    await tx(this.k.lockPool, async (c) => {
      const res = await c.query('DELETE FROM blocked_people WHERE owner_sub = $1', [sub]);
      if (res.rowCount) await audit(this.k, c, admin.sub, 'admin_unblock_person', null, { owner_sub: sub });
    });
  }

  async remove(admin: User, id: string, reason: string): Promise<void> {
    const text = why(reason);
    await tx(this.k.lockPool, async (c) => {
      const r = UUID.test(id) ? await lockRental(c, id) : undefined;
      if (!r) throw new HttpProblem(404, 'unknown_rental', 'No such rental');
      if (r.state !== 'stopped' && r.state !== 'failed') throw new HttpProblem(409, 'not_stopped', 'Stop it first');
      await updateRental(this.k, c, id, { delete_requested: true, delete_requested_at: this.k.now(), backend_state: 'suspended', message: 'Being deleted.', next_check_at: this.k.now() });
      await audit(this.k, c, admin.sub, 'admin_delete', id, { reason: text });
    });
    await this.lifecycle.step(id);
  }

  // ------------------------------------------------------------------------------------------------------------------ lists
  problems(): Promise<Problem[]> {
    return problems(this.k.pool, this.k.now());
  }

  /** Numbers only, for the staff app. */
  problemSummary(): Promise<{ waiting: number; oldest: Date | null }> {
    return problemSummary(this.k.pool, this.k.now());
  }

  async byIds(ids: string[]): Promise<Rental[]> {
    return (await this.k.pool.query<Rental>(`${RENTAL_SELECT} WHERE r.id = ANY($1) ORDER BY array_position($1, r.id)`, [ids])).rows;
  }

  async list(f: { state?: string; owner?: string; backend?: string } = {}): Promise<Rental[]> {
    return (await this.k.pool.query<Rental>(
      `${RENTAL_SELECT} WHERE ($1::text IS NULL AND r.state <> 'deleted' OR r.state = $1) AND ($2::text IS NULL OR r.owner_sub = $2) AND ($3::text IS NULL OR r.backend = $3)
        ORDER BY r.created_at DESC LIMIT 500`, [f.state || null, f.owner || null, f.backend || null])).rows;
  }

  async auditLog(limit = 200, rentalId?: string): Promise<{ actor_sub: string; action: string; rental_id: string | null; detail: Record<string, unknown>; created_at: Date }[]> {
    return (await this.k.pool.query(
      'SELECT actor_sub, action, rental_id, detail, created_at FROM audit_log WHERE ($2::uuid IS NULL OR rental_id = $2) ORDER BY id DESC LIMIT $1', [limit, rentalId ?? null])).rows;
  }

  // ------------------------------------------------------------------------------------------------------------------ abuse reports
  /** Any signed-in person. `target` is what they saw: an address, a rental id, a lobby link. */
  async report(u: User, input: Record<string, unknown>): Promise<void> {
    const target = String(input.target ?? '').trim();
    const detail = String(input.detail ?? '').trim();
    const category = String(input.category ?? '');
    if (target.length < 3 || target.length > 500) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'Say what you are reporting, for example the address of the site.');
    if (detail.length < 10 || detail.length > 4000) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'Describe the problem in 10 to 4000 characters.');
    if (!(ABUSE_CATEGORIES as readonly string[]).includes(category)) throw new HttpProblem(400, 'invalid_request', 'Pick a category');
    const recent = await this.k.pool.query('SELECT 1 FROM abuse_reports WHERE reporter_sub = $1 AND created_at > $2', [u.sub, new Date(this.k.now().getTime() - 3600_000)]);
    if (recent.rowCount! >= this.k.s.limits.reportsPerHour) throw new HttpProblem(429, 'rate_limited', 'Too many reports', 'Thank you. Please wait a while before sending more.');
    const match = await this.match(target);
    const { rows } = await this.k.pool.query<{ id: string }>(
      'INSERT INTO abuse_reports (rental_id, target, category, detail, reporter_sub, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING id',
      [match ?? null, target, category, detail, u.sub, this.k.now()]);
    this.k.log.warn({ report_id: rows[0]!.id, rental_id: match, category }, 'abuse report received');
    await audit(this.k, this.k.pool, u.sub, 'abuse_report', match ?? null, { report_id: rows[0]!.id, category });
  }

  /** The rental behind an address or id. The reporter is not told whether one was found. */
  private async match(target: string): Promise<string | undefined> {
    const id = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(target)?.[0];
    if (id) return (await this.k.pool.query<{ id: string }>('SELECT id FROM rentals WHERE id = $1', [id])).rows[0]?.id;
    const host = target.replace(/^https?:\/\//i, '').split(/[/?#:\s]/)[0]!.toLowerCase();
    const suffix = `.${this.k.s.appsDomain}`;
    const site = host.endsWith(suffix) ? host.slice(0, -suffix.length) : null;
    return (await this.k.pool.query<{ id: string }>(
      `SELECT id FROM rentals WHERE claim_name = $1 OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(endpoints) WHEN 'array' THEN endpoints ELSE '[]' END) e WHERE e->>'url' = $2) LIMIT 1`, [site, target])).rows[0]?.id;
  }

  async reports(state = 'open'): Promise<AbuseReport[]> {
    return (await this.k.pool.query<AbuseReport>(
      `SELECT a.*, r.label AS rental_label, r.state AS rental_state, r.owner_sub FROM abuse_reports a LEFT JOIN rentals r ON r.id = a.rental_id
        WHERE a.state = $1 ORDER BY a.created_at DESC LIMIT 200`, [state])).rows;
  }

  /** Closes a report; `stop` also force-stops the rental it is about. */
  async handleReport(admin: User, id: string, o: { dismiss: boolean; stop: boolean; note: string }): Promise<void> {
    const note = why(o.note);
    const a = UUID.test(id) ? (await this.k.pool.query<AbuseReport>(`SELECT * FROM abuse_reports WHERE id = $1`, [id])).rows[0] : undefined;
    if (!a) throw new HttpProblem(404, 'unknown_report', 'No such report');
    if (a.state !== 'open') return;
    if (o.stop && !o.dismiss) {
      if (!a.rental_id) throw new HttpProblem(409, 'no_rental', 'No rental is linked to this report', 'Find it in the list and stop it there.');
      await this.stop(admin, a.rental_id, `abuse report: ${note}`);
    }
    await this.k.pool.query(`UPDATE abuse_reports SET state = $2, handled_by = $3, resolution = $4, handled_at = $5, updated_at = $5 WHERE id = $1 AND state = 'open'`,
      [id, o.dismiss ? 'dismissed' : 'resolved', admin.sub, note, this.k.now()]);
    await audit(this.k, this.k.pool, admin.sub, o.dismiss ? 'abuse_dismiss' : 'abuse_resolve', a.rental_id, { report_id: id, note, stopped: o.stop && !o.dismiss });
  }

  // ------------------------------------------------------------------------------------------------------------------ catalogue
  async allPlans(): Promise<Plan[]> {
    return (await this.k.pool.query<Plan>('SELECT * FROM plans ORDER BY sort_order, name')).rows;
  }

  /** For new rentals only: running ones keep the terms they were rented with. */
  async editPlan(admin: User, slug: string, f: Record<string, unknown>): Promise<void> {
    const p = (await this.k.pool.query<Plan>('SELECT * FROM plans WHERE slug = $1', [slug])).rows[0];
    if (!p) throw new HttpProblem(404, 'unknown_plan', 'No such plan');
    const text = (v: unknown, name: string, max: number) => {
      const t = String(v ?? '').trim();
      if (!t || t.length > max) throw new HttpProblem(400, 'invalid_request', 'Please check the form', `${name} must have 1 to ${max} characters.`);
      return t;
    };
    const next = {
      name: text(f.name, 'Name', 80), description: text(f.description, 'Description', 500), active: f.active === 'on',
      units_per_period: whole(f.units_per_period, 'Units', 0, 1000), display_tokens_per_period: whole(f.display_tokens_per_period, 'Tokens', 0, 100_000),
      max_periods: whole(f.max_periods, 'Longest booking', 1, 2000), weekly_hours: String(f.weekly_hours ?? '').trim() === '' ? null : whole(f.weekly_hours, 'Hours per week', 1, 168),
      resources: {
        ...p.resources,
        cpu_millicores: whole(f.cpu_millicores, 'CPU', 50, 16_000), memory_mib: whole(f.memory_mib, 'Memory', 64, 32_768), storage_gib: whole(f.storage_gib, 'Storage', 0, 200),
        egress_mbps: whole(f.egress_mbps, 'Network', 1, 1000), max_processes: whole(f.max_processes, 'Processes', 16, 4096),
      },
    };
    // Free is free on both sides: with units the ledger would charge for a plan that says it costs nothing, and the other way round.
    if (!next.units_per_period !== !next.display_tokens_per_period) throw new HttpProblem(400, 'invalid_request', 'Please check the form', 'Units and tokens are both 0 (a free plan) or both above 0.');
    await this.k.pool.query(
      `UPDATE plans SET name = $2, description = $3, active = $4, units_per_period = $5, display_tokens_per_period = $6, max_periods = $7, resources = $8, updated_at = $9, weekly_hours = $10 WHERE slug = $1`,
      [slug, next.name, next.description, next.active, next.units_per_period, next.display_tokens_per_period, next.max_periods, next.resources, this.k.now(), next.weekly_hours]);
    await audit(this.k, this.k.pool, admin.sub, 'plan_edit', null, { slug, before: { active: p.active, units: p.units_per_period, tokens: p.display_tokens_per_period, max: p.max_periods, hours: p.weekly_hours, resources: p.resources }, after: { active: next.active, units: next.units_per_period, tokens: next.display_tokens_per_period, max: next.max_periods, hours: next.weekly_hours, resources: next.resources } });
  }

  /** The same for the moderator portal: only the fields that are sent change. */
  async patchPlan(admin: User, slug: string, b: Record<string, unknown>): Promise<void> {
    const p = (await this.k.pool.query<Plan>(`SELECT * FROM plans WHERE slug = $1 AND period = 'week'`, [slug])).rows[0];
    if (!p) throw new HttpProblem(404, 'unknown_plan', 'No such plan');
    const known = ['name', 'description', 'active', 'units_per_week', 'tokens_per_week', 'weekly_hours', 'excluded_images', 'cpu_millicores', 'memory_mib', 'storage_gib', 'database_mib', 'egress_mbps', 'max_processes'];
    const strange = Object.keys(b).find((k) => !known.includes(k));
    if (strange) throw new HttpProblem(400, 'invalid_request', 'Please check the values', `Unknown field: ${strange.slice(0, 60)}`);
    // Only "no limit of hours" is a null that means something.
    const empty = Object.keys(b).find((k) => b[k] === null && k !== 'weekly_hours');
    if (empty) throw new HttpProblem(400, 'invalid_request', 'Please check the values', `${empty} must not be null.`);
    const { images, database } = { images: b.excluded_images, database: b.database_mib };
    if (images !== undefined && !(Array.isArray(images) && images.length <= 50 && images.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9.-]{1,39}$/.test(x)))) throw new HttpProblem(400, 'invalid_request', 'Please check the values', 'excluded_images must be a list of system ids.');
    const db = database === undefined ? undefined : whole(database, 'Database', 0, 10_000);
    if (b.active !== undefined && typeof b.active !== 'boolean') throw new HttpProblem(400, 'invalid_request', 'Please check the values', 'active must be true or false.');
    await this.editPlan(admin, slug, {
      name: b.name ?? p.name, description: b.description ?? p.description, active: (b.active ?? p.active) ? 'on' : '', units_per_period: b.units_per_week ?? p.units_per_period, display_tokens_per_period: b.tokens_per_week ?? p.display_tokens_per_period,
      max_periods: p.max_periods, weekly_hours: b.weekly_hours === undefined ? p.weekly_hours : b.weekly_hours, cpu_millicores: b.cpu_millicores ?? p.resources.cpu_millicores, memory_mib: b.memory_mib ?? p.resources.memory_mib,
      storage_gib: b.storage_gib ?? p.resources.storage_gib, egress_mbps: b.egress_mbps ?? p.resources.egress_mbps, max_processes: b.max_processes ?? p.resources.max_processes,
    });
    if (images === undefined && db === undefined) return;
    await this.k.pool.query(
      `UPDATE plans SET excluded_images = coalesce($2, excluded_images), resources = CASE WHEN $3::int IS NULL THEN resources ELSE jsonb_set(resources, '{extra,database_mib}', to_jsonb($3::int)) END, updated_at = $4 WHERE slug = $1`,
      [slug, images ?? null, db ?? null, this.k.now()]);
    await audit(this.k, this.k.pool, admin.sub, 'plan_edit', null, { slug, before: { excluded_images: p.excluded_images, database_mib: p.resources.extra?.database_mib ?? 0 }, after: { excluded_images: images, database_mib: db } });
  }

  async places(): Promise<{ backend: string; places: number | null; paid_only: number }[]> {
    return (await this.k.pool.query('SELECT backend, places, paid_only FROM service_places ORDER BY backend')).rows;
  }

  /** places null: the platform alone decides when it is full. */
  async patchPlaces(admin: User, backend: string, b: Record<string, unknown>): Promise<void> {
    const before = (await this.places()).find((x) => x.backend === backend);
    if (!before) throw new HttpProblem(404, 'unknown_service', 'No such service');
    const places = b.places === undefined ? before.places : b.places === null ? null : whole(b.places, 'Places', 0, 10_000);
    const paidOnly = b.paid_only === undefined ? before.paid_only : whole(b.paid_only, 'Places for paid plans', 0, 10_000);
    if (places !== null && paidOnly > places) throw new HttpProblem(400, 'invalid_request', 'Please check the values', 'There cannot be more places for paid plans than places.');
    await this.k.pool.query('UPDATE service_places SET places = $2, paid_only = $3, updated_at = $4 WHERE backend = $1', [backend, places, paidOnly, this.k.now()]);
    await audit(this.k, this.k.pool, admin.sub, 'places_edit', null, { backend, before: { places: before.places, paid_only: before.paid_only }, after: { places, paid_only: paidOnly } });
  }

  async patchLimits(admin: User, b: Record<string, unknown>): Promise<void> {
    const range: Record<string, [number, number]> = { max_rentals: [0, 50], creates_per_hour: [0, 1000], cpu_millicores: [0, 64_000], memory_mib: [0, 262_144], storage_gib: [0, 10_000] };
    const next = Object.entries(b).map(([name, v]): [string, number] => {
      const r = Object.hasOwn(range, name) ? range[name]! : undefined;
      if (!r) throw new HttpProblem(400, 'invalid_request', 'Please check the values', `Unknown field: ${name.slice(0, 60)}`);
      return [name, whole(v, name, ...r)];
    });
    if (!next.length) return;
    const before = Object.fromEntries((await this.k.pool.query<{ name: string; value: number }>('SELECT name, value FROM app_limits')).rows.map((x) => [x.name, x.value]));
    await tx(this.k.pool, async (c) => {
      for (const [name, value] of next) await c.query('INSERT INTO app_limits (name, value, updated_by, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (name) DO UPDATE SET value = $2, updated_by = $3, updated_at = $4', [name, value, admin.sub, this.k.now()]);
      await audit(this.k, c, admin.sub, 'limits_edit', null, { before, after: Object.fromEntries(next) });
    });
  }
}
