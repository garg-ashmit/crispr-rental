import type { Q } from '../db.js';
import { BackendError } from '../backends/types.js';
import { HttpProblem } from '../problem.js';
import { type S3Settings, presignGet } from '../storage/presign.js';
import { emitNotice } from './events.js';
import { type Core, type Rental, DAY_MS, UUID, audit } from './types.js';

/** Backends delete an export after this time. */
export const EXPORT_DAYS = 7;
const GIVE_UP_MS = DAY_MS;

export interface RentalExport {
  id: string; rental_id: string; backend_export_id: string; state: 'running' | 'ready' | 'failed' | 'empty' | 'deleted'; message: string;
  bucket: string | null; object_key: string | null; bytes: string | null; requested_by: string; finished_at: Date | null; created_at: Date;
}

export class Exports {
  constructor(private k: Core, private s3?: S3Settings) {}

  /** Without file storage nobody could download one. */
  get on(): boolean {
    return !!this.s3;
  }

  async list(rentalId: string): Promise<RentalExport[]> {
    return (await this.k.pool.query<RentalExport>('SELECT * FROM rental_exports WHERE rental_id = $1 ORDER BY created_at DESC LIMIT 20', [rentalId])).rows;
  }

  available(x: RentalExport): boolean {
    return x.state === 'ready' && !!x.finished_at && x.finished_at.getTime() + EXPORT_DAYS * DAY_MS > this.k.now().getTime();
  }

  /** When the member may ask for the next copy; undefined: now. The last copy the platform makes by itself does not count. */
  async nextAt(rentalId: string, sub: string): Promise<Date | undefined> {
    const last = (await this.k.pool.query<{ created_at: Date }>(`SELECT created_at FROM rental_exports WHERE rental_id = $1 AND requested_by = $2 AND state <> 'failed' ORDER BY created_at DESC LIMIT 1`, [rentalId, sub])).rows[0];
    const next = last && new Date(last.created_at.getTime() + DAY_MS);
    return next && next > this.k.now() ? next : undefined;
  }

  /** Asks the backend for an export. The caller holds the rental's row lock. BackendErrors pass through. */
  async start(c: Q, r: Rental, actor: string): Promise<RentalExport> {
    const running = (await c.query<RentalExport>(`SELECT * FROM rental_exports WHERE rental_id = $1 AND state = 'running'`, [r.id])).rows[0];
    if (running) return running;
    const b = await this.k.backends[r.backend].export(r.id).catch((e: unknown) => {
      if (e instanceof BackendError && e.code === 'nothing_to_export') return { export_id: 'none', state: 'empty' as const, message: 'There is no stored data to export.' };
      throw e;
    });
    const t = this.k.now();
    // Never trust "ready" from the first answer: the status poll checks the location.
    const state = b.state === 'ready' ? 'running' : b.state;
    const { rows } = await c.query<RentalExport>(
      `INSERT INTO rental_exports (rental_id, backend_export_id, state, message, requested_by, finished_at, next_check_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7) RETURNING *`,
      [r.id, b.export_id, state, b.message, actor, state === 'running' ? null : t, t]);
    await audit(this.k, c, actor, 'export', r.id, { export_id: rows[0]!.id });
    return rows[0]!;
  }

  /** Follows running exports. */
  async poll(limit = 20): Promise<number> {
    const { rows } = await this.k.pool.query<RentalExport & { backend: Rental['backend']; owner_sub: string; rental_state: Rental['state']; plan_slug: string }>(
      `SELECT x.*, r.backend, r.owner_sub, r.state AS rental_state, (SELECT slug FROM plans p WHERE p.id = r.plan_id) AS plan_slug FROM rental_exports x JOIN rentals r ON r.id = x.rental_id WHERE x.state = 'running' AND x.next_check_at <= $1 ORDER BY x.next_check_at LIMIT $2`,
      [this.k.now(), limit]);
    for (const x of rows) {
      const now = this.k.now();
      const finish = (state: RentalExport['state'], message: string, at: { bucket?: string; key?: string; bytes?: number } = {}) => this.k.pool.query(
        `UPDATE rental_exports SET state = $2, message = $3, bucket = $4, object_key = $5, bytes = $6, finished_at = $7, updated_at = $7 WHERE id = $1 AND state = 'running'`,
        [x.id, state, message, at.bucket ?? null, at.key ?? null, at.bytes ?? null, now]);
      try {
        const b = await this.k.backends[x.backend].exportStatus(x.rental_id, x.backend_export_id);
        if (b.state === 'ready') {
          // A backend may only point at its own files of this rental: the core signs links with its own key.
          if (b.bucket !== this.k.s.exportsBucket || !b.key?.startsWith(`${this.k.s.envName}/${x.backend}/${x.rental_id}/`) || b.key.includes('..')) {
            this.k.log.error({ rental_id: x.rental_id, backend: x.backend }, 'export location refused: outside the prefix of this rental');
            await finish('failed', 'The export was stored in an unexpected place. The club was told.');
          } else {
            await finish('ready', b.message, b);
            if (x.requested_by === x.owner_sub) await emitNotice(this.k, this.k.pool, { id: x.rental_id, owner_sub: x.owner_sub, backend: x.backend, plan_slug: x.plan_slug }, x.rental_state, 'copy_ready');
          }
          continue;
        }
        if (b.state !== 'running') { await finish(b.state, b.message || 'The export failed. Try again.'); continue; }
      } catch (e) {
        if (e instanceof BackendError && e.terminal) { await finish('failed', 'The platform no longer knows this export. Try again.'); continue; }
        this.k.log.warn({ rental_id: x.rental_id, err: (e as Error).message }, 'export status not available');
      }
      if (now.getTime() - x.created_at.getTime() > GIVE_UP_MS) await finish('failed', 'The export took too long. Try again.');
      else await this.k.pool.query('UPDATE rental_exports SET next_check_at = $2, updated_at = $3 WHERE id = $1', [x.id, new Date(now.getTime() + 10_000), now]);
    }
    return rows.length;
  }

  /** A download link of at most 15 minutes, for the member who rents it. */
  async link(sub: string, rentalId: string, exportId: string): Promise<string> {
    const missing = new HttpProblem(404, 'unknown_export', 'No such export');
    if (!UUID.test(rentalId) || !UUID.test(exportId)) throw missing;
    const x = (await this.k.pool.query<RentalExport & { label: string }>(
      'SELECT x.*, r.label FROM rental_exports x JOIN rentals r ON r.id = x.rental_id WHERE x.id = $1 AND x.rental_id = $2 AND r.owner_sub = $3', [exportId, rentalId, sub])).rows[0];
    if (!x) throw missing;
    if (!this.available(x)) throw new HttpProblem(410, 'export_gone', 'This export is not available', `Exports are kept for ${EXPORT_DAYS} days.`);
    if (!this.s3) throw new HttpProblem(503, 'downloads_off', 'Downloads are not set up yet', 'The export exists, but this prototype has no file storage connected.');
    await audit(this.k, this.k.pool, sub, 'export_download', rentalId, { export_id: x.id });
    const extension = /(\.tar\.gz|\.tar\.zst|\.zip)$/.exec(x.object_key!)?.[1] ?? '';
    return presignGet(this.s3, x.bucket!, x.object_key!, { filename: `${x.label}-${x.created_at.toISOString().slice(0, 10)}${extension}`, now: this.k.now() });
  }
}
