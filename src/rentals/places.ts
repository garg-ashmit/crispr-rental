import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { BackendError, type Capacity } from '../backends/types.js';
import type { BackendName } from '../config.js';
import type { Q } from '../db.js';
import { HttpProblem } from '../problem.js';
import { type Core, LIVE_STATES, UUID } from './types.js';

const ASK_MS = 10_000;
/** From the notice until the place goes to the next person. */
export const TURN_MINUTES = 15;

export interface QueueEntry {
  id: string; seq: string; backend: BackendName; owner_sub: string; owner_email: string | null; roles: string[]; plan_id: string | null; input: Record<string, unknown>; label: string;
  rental_id: string | null; free: boolean; state: 'waiting' | 'offered' | 'done' | 'missed' | 'left' | 'failed'; message: string; offered_at: Date | null; expires_at: Date | null; created_at: Date; updated_at: Date;
}

export interface Load {
  state: 'normal' | 'busy' | 'full';
  used: number;
  /** undefined: nobody told us a number. */
  total?: number;
  paidOnly: number;
  waiting: number;
}
export type Room = 'yes' | 'busy' | 'full';

/** How full a service is, and who gets the next place. */
export class Places {
  private asked = new Map<BackendName, { at: number; answer: Capacity | undefined }>();
  constructor(private k: Core) {}

  /** Without a number nobody can count along, so only one person a minute gets a place: by then the platform knows about it. */
  async mayOfferAgain(c: Q, backend: BackendName): Promise<boolean> {
    return !(await c.query(`SELECT 1 FROM queue_entries WHERE backend = $1 AND offered_at > $2 LIMIT 1`, [backend, new Date(this.k.now().getTime() - 60_000)])).rowCount;
  }

  /** Everybody who takes or gives a place of one service does it one after the other. */
  lock(c: pg.PoolClient, backend: BackendName): Promise<unknown> {
    return c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`rental-places:${backend}`]);
  }

  /** A platform without this answer (404) or without any answer tells us nothing; then only our own count decides. */
  private async capacity(backend: BackendName): Promise<Capacity | undefined> {
    const had = this.asked.get(backend);
    const now = Date.now();
    if (had && now - had.at < ASK_MS) return had.answer;
    let answer: Capacity | undefined;
    if (this.k.backends[backend].mode !== 'off') {
      answer = await this.k.backends[backend].capacity().catch((e: unknown) => {
        if (!(e instanceof BackendError && e.status === 404)) this.k.log.warn({ backend, err: (e as Error).message }, 'capacity not available');
        return e instanceof BackendError && e.status === 404 ? undefined : had?.answer;
      });
    }
    this.asked.set(backend, { at: now, answer });
    return answer;
  }

  /** `except`: a person whose own offered place does not count against them. */
  async load(backend: BackendName, c: Q = this.k.pool, except?: string): Promise<Load> {
    const says = await this.capacity(backend);
    const row = (await c.query<{ places: number | null; paid_only: number; mine: number; offered: number; waiting: number }>(
      `SELECT s.places, s.paid_only,
              (SELECT count(*)::int FROM rentals WHERE backend = $1 AND state = ANY($2) AND paused_at IS NULL) AS mine,
              (SELECT count(*)::int FROM queue_entries WHERE backend = $1 AND state = 'offered' AND owner_sub IS DISTINCT FROM $3) AS offered,
              (SELECT count(*)::int FROM queue_entries WHERE backend = $1 AND state = 'waiting') AS waiting
         FROM service_places s WHERE s.backend = $1`, [backend, LIVE_STATES, except ?? null])).rows[0] ?? { places: null, paid_only: 0, mine: 0, offered: 0, waiting: 0 };
    // Only the Linux platform counts places. Hosting tells megabytes of memory, which cannot be compared with our numbers: there its word "full" decides.
    const counts = backend === 'linux-instances';
    const totals = [row.places, counts ? says?.total : undefined].filter((n): n is number => typeof n === 'number');
    const total = totals.length ? Math.min(...totals) : undefined;
    // The platform's number can be a few seconds old, ours does not know what others run there: the higher one is safe.
    const used = Math.max(row.mine, counts ? says?.used ?? 0 : 0) + row.offered;
    const full = says?.state === 'full' || (total !== undefined && used >= total);
    return { state: full ? 'full' : says?.state === 'busy' ? 'busy' : 'normal', used: total === undefined ? used : Math.min(used, total), total, paidOnly: row.paid_only, waiting: row.waiting };
  }

  /** May this plan start now? Somebody new never passes the people who wait. */
  room(l: Load, free: boolean, fromQueue = false): Room {
    if (l.state === 'full' || (!fromQueue && l.waiting > 0)) return 'full';
    if (free && l.total !== undefined && l.used >= l.total - l.paidOnly) return 'full';
    return l.state === 'busy' && !free ? 'busy' : 'yes';
  }

  // ------------------------------------------------------------------------------------------------------------------ queue
  async entry(sub: string, backend?: BackendName): Promise<QueueEntry[]> {
    return (await this.k.pool.query<QueueEntry>(
      `SELECT * FROM queue_entries WHERE owner_sub = $1 AND ($2::text IS NULL OR backend = $2) AND (state IN ('waiting', 'offered') OR (state IN ('missed', 'failed') AND updated_at > $3)) ORDER BY seq`,
      [sub, backend ?? null, new Date(this.k.now().getTime() - 86_400_000)])).rows;
  }

  async ahead(e: QueueEntry): Promise<number> {
    return (await this.k.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM queue_entries WHERE backend = $1 AND state = 'waiting' AND seq < $2`, [e.backend, e.seq])).rows[0]!.n;
  }

  async join(c: Q, e: Pick<QueueEntry, 'backend' | 'owner_sub' | 'owner_email' | 'roles' | 'plan_id' | 'input' | 'label' | 'rental_id' | 'free'>): Promise<string> {
    const id = randomUUID();
    const t = this.k.now();
    try {
      await c.query(
        `INSERT INTO queue_entries (id, backend, owner_sub, owner_email, roles, plan_id, input, label, rental_id, free, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
        [id, e.backend, e.owner_sub, e.owner_email, e.roles, e.plan_id, JSON.stringify(e.input), e.label, e.rental_id, e.free, t]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new HttpProblem(409, 'already_queued', 'You are already in this queue', 'One place per service is possible. Leave the queue first to order something else.');
      throw err;
    }
    return id;
  }

  async leave(sub: string, id: string): Promise<void> {
    if (!UUID.test(id)) throw new HttpProblem(404, 'unknown_entry', 'No such place in the queue');
    await this.k.pool.query(`UPDATE queue_entries SET state = 'left', input = '{}', owner_email = NULL, updated_at = $3 WHERE id = $1 AND owner_sub = $2 AND state IN ('waiting', 'offered', 'missed', 'failed')`, [id, sub, this.k.now()]);
  }

  async finish(c: Q, id: string, state: 'done' | 'missed' | 'failed', message = ''): Promise<void> {
    await c.query(`UPDATE queue_entries SET state = $2, message = $3, input = '{}', owner_email = NULL, updated_at = $4 WHERE id = $1`, [id, state, message.slice(0, 500), this.k.now()]);
  }
}
