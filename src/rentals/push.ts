import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BackendError } from '../backends/types.js';
import { type Q, tx } from '../db.js';
import { type Core, type Rental, DAY_MS, audit, lockRental, updateRental } from './types.js';

export const PUSHES_PER_DAY = 20;
const COMMIT = /^(?!0+$)([0-9a-f]{40}|[0-9a-f]{64})$/;

export interface PushDeploy {
  rental_id: string; enabled: boolean; pending_commit: string | null; deployed_commit: string | null; message: string; updated_at: Date;
}

/** "https://Git.example/A/b.git/" and "https://git.example/a/b" are one repository. The same rule is in the SQL below. */
export const sameRepo = (url: string): string => url.toLowerCase().replace(/(\.git)?\/*$/, '');

/** X-Forgejo-Signature: hex HMAC-SHA256 of the raw body, compared in constant time. */
export function signedBy(secret: string, body: Buffer, signature: unknown): boolean {
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'));
}

/** What the platform was last told to build: a pushed commit, or the member's own choice. */
export async function deployedSpec(c: Q, r: Pick<Rental, 'id' | 'spec'>): Promise<Record<string, unknown>> {
  const commit = (await c.query<{ deployed_commit: string | null }>('SELECT deployed_commit FROM push_deploys WHERE rental_id = $1', [r.id])).rows[0]?.deployed_commit;
  return commit ? { ...r.spec, git_ref: commit } : r.spec;
}

/**
 * Push to deploy. Campus Git reports every push; receive() only writes down the newest commit, pass() hands exactly that commit to the
 * platform. A burst of pushes therefore builds once, and a platform that is down gets the newest commit when it is back.
 */
export class PushDeploys {
  constructor(private k: Core) {}

  /** Offered only for repositories of the Git server whose messages we can check. */
  offered(r: Pick<Rental, 'backend' | 'spec'>): boolean {
    return !!this.k.s.pushFrom && r.backend === 'hosting' && sameRepo(String(r.spec.git_url ?? '')).startsWith(`${sameRepo(this.k.s.pushFrom)}/`);
  }

  async get(rentalId: string): Promise<PushDeploy | undefined> {
    return (await this.k.pool.query<PushDeploy>('SELECT * FROM push_deploys WHERE rental_id = $1', [rentalId])).rows[0];
  }

  async set(c: Q, rentalId: string, enabled: boolean): Promise<void> {
    await c.query(
      `INSERT INTO push_deploys (rental_id, enabled, created_at, updated_at) VALUES ($1, $2, $3, $3)
       ON CONFLICT (rental_id) DO UPDATE SET enabled = $2, pending_commit = NULL, message = '', updated_at = $3`, [rentalId, enabled, this.k.now()]);
  }

  /** The member chose a source by hand: that wins over anything pushed before. */
  async forget(c: Q, rentalId: string): Promise<void> {
    await c.query(`UPDATE push_deploys SET pending_commit = NULL, deployed_commit = NULL, message = '', updated_at = $2 WHERE rental_id = $1`, [rentalId, this.k.now()]);
  }

  /** One message with a good signature. Returns what became of it. */
  async receive(body: Buffer): Promise<{ rentals: number } | { ignored: string }> {
    let m: { ref?: unknown; after?: unknown; repository?: { clone_url?: unknown; default_branch?: unknown; private?: unknown } } | null;
    try { m = JSON.parse(body.toString()) as typeof m; } catch { return { ignored: 'not JSON' }; }
    const repo = m?.repository;
    if (!repo || typeof repo.clone_url !== 'string') return { ignored: 'no repository' };
    if (repo.private !== false) return { ignored: 'private repository' };
    const branch = typeof m!.ref === 'string' && m!.ref.startsWith('refs/heads/') ? m!.ref.slice(11) : '';
    if (!branch || typeof m!.after !== 'string' || !COMMIT.test(m!.after)) return { ignored: 'not a branch update' };
    // The delivery id is not signed, the body is: a repeated or replayed message has the same digest.
    const h = createHash('sha256').update(body).digest('hex');
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    return tx(this.k.pool, async (c) => {
      if (!(await c.query(`INSERT INTO processed_events (id, type) VALUES ($1, 'git.push') ON CONFLICT DO NOTHING`, [id])).rowCount) return { ignored: 'repeated' };
      const { rowCount } = await c.query(
        `UPDATE push_deploys p SET pending_commit = $3, message = 'Received, waiting to be built.', retry_at = $4, updated_at = $4
           FROM rentals r WHERE r.id = p.rental_id AND p.enabled AND r.backend = 'hosting' AND r.state <> 'deleted' AND NOT r.delete_requested
            AND lower(regexp_replace(r.spec->>'git_url', '(\\.git)?/*$', '')) = $1 AND coalesce(r.spec->>'git_ref', $5) = $2`,
        [sameRepo(repo.clone_url as string), branch, m!.after, this.k.now(), String(repo.default_branch ?? '')]);
      return { rentals: rowCount ?? 0 };
    });
  }

  /** Hands waiting commits to the platform. Stopped rentals keep theirs until they run again. */
  async pass(limit = 20): Promise<number> {
    const { rows } = await this.k.pool.query<{ rental_id: string }>(
      `SELECT p.rental_id FROM push_deploys p JOIN rentals r ON r.id = p.rental_id
        WHERE p.pending_commit IS NOT NULL AND p.retry_at <= $1 AND r.state IN ('provisioning', 'active', 'expiring') AND r.stop_requested_at IS NULL AND NOT r.delete_requested
        ORDER BY p.retry_at LIMIT $2`, [this.k.now(), limit]);
    let n = 0;
    for (const { rental_id } of rows) {
      try {
        if (await tx(this.k.lockPool, (c) => this.deploy(c, rental_id))) n++;
      } catch (e) {
        this.k.log.warn({ rental_id, err: (e as Error).message }, 'push not deployed');
      }
    }
    return n;
  }

  private async deploy(c: Q, id: string): Promise<boolean> {
    const r = await lockRental(c, id, true);
    if (!r || !['provisioning', 'active', 'expiring'].includes(r.state) || r.stop_requested_at || r.delete_requested) return false;
    const p = (await c.query<PushDeploy>('SELECT * FROM push_deploys WHERE rental_id = $1', [id])).rows[0];
    if (!p?.enabled || !p.pending_commit) return false;
    const now = this.k.now();
    const commit = p.pending_commit;
    // A newer push may arrive while the platform answers: it stays waiting.
    const done = (message: string, deployed: string | null) => c.query(
      `UPDATE push_deploys SET deployed_commit = coalesce($3, deployed_commit), message = CASE WHEN pending_commit = $2 THEN $4 ELSE message END,
              pending_commit = NULLIF(pending_commit, $2), updated_at = $5 WHERE rental_id = $1`, [id, commit, deployed, message, now]);
    const later = (message: string, at: Date) => c.query('UPDATE push_deploys SET message = $2, retry_at = $3, updated_at = $4 WHERE rental_id = $1', [id, message, at, now]);

    const today = (await c.query<{ created_at: Date }>(
      `SELECT created_at FROM audit_log WHERE rental_id = $1 AND action = 'push_deploy' AND created_at > $2 ORDER BY created_at`, [id, new Date(now.getTime() - DAY_MS)])).rows;
    if (today.length >= PUSHES_PER_DAY) {
      await later(`At most ${PUSHES_PER_DAY} pushes a day are built. The newest one waits for its turn.`, new Date(today[today.length - PUSHES_PER_DAY]!.created_at.getTime() + DAY_MS));
      return false;
    }
    const short = commit.slice(0, 8);
    try {
      await this.k.backends[r.backend].put(id, { owner_sub: r.owner_sub, plan: r.resources, spec: { ...r.spec, git_ref: commit } });
    } catch (e) {
      if (!(e instanceof BackendError)) throw e;
      if (e.terminal) await done(`${short} was not built: ${e.message}`.slice(0, 500), null);
      else await later(e.status === 429 ? `${short} waits: ${e.message}`.slice(0, 500) : `${short} waits for the platform to answer.`, new Date(now.getTime() + (e.status === 429 ? 3600_000 : 60_000)));
      return false;
    }
    await done(`${short} was sent to be built. The result is under Builds.`, commit);
    await updateRental(this.k, c, id, { backend_checked_at: null });
    await audit(this.k, c, 'campus-git', 'push_deploy', id, { commit });
    return true;
  }
}
