import type { Q } from '../db.js';
import { LIVE_STATES } from './types.js';

export const PROBLEM_LABEL = {
  failed: 'Could not start, or was lost', not_stopping: 'Does not stop', not_deleted: 'Is not deleted', not_handled: 'Nobody looks after it',
  app_down: 'Paid, but not running', not_charged: 'Tokens not settled',
} as const;
export type ProblemKind = keyof typeof PROBLEM_LABEL;
export interface Problem { id: string; problem: ProblemKind; since: Date }

/** Rentals an admin should look at, each once with its oldest problem. Short hiccups repair themselves and are not listed. Reads only. */
const SQL = `
  SELECT r.id, x.problem, x.since FROM rentals r CROSS JOIN LATERAL (
    SELECT * FROM (VALUES
      ('failed', CASE WHEN r.state = 'failed' AND NOT r.delete_requested THEN coalesce(r.stopped_at, r.updated_at) END),
      ('not_stopping', CASE WHEN r.state = ANY($2) AND r.stop_requested_at < $1::timestamptz - interval '15 minutes' THEN r.stop_requested_at END),
      -- Without a request the last export may take up to 3 days first.
      ('not_deleted', CASE WHEN r.state NOT IN ('stopped', 'failed') THEN NULL
                           WHEN r.delete_requested THEN CASE WHEN r.delete_requested_at < $1::timestamptz - interval '1 hour' THEN r.delete_requested_at END
                           WHEN NOT r.admin_locked AND r.delete_after < $1::timestamptz - interval '4 days' THEN r.delete_after END),
      ('not_handled', CASE WHEN r.state <> 'deleted' AND r.next_check_at < $1::timestamptz - interval '15 minutes' THEN r.next_check_at END),
      ('app_down', CASE WHEN r.state IN ('active', 'expiring') AND r.backend_failed_at < $1::timestamptz - interval '10 minutes' THEN r.backend_failed_at END),
      ('not_charged', (SELECT min(b.closed_at) FROM billing_periods b WHERE b.rental_id = r.id AND b.state = 'closing' AND b.closed_at < $1::timestamptz - interval '1 hour'))
    ) v (problem, since) WHERE since IS NOT NULL ORDER BY since LIMIT 1) x
  WHERE r.state <> 'deleted' OR EXISTS (SELECT 1 FROM billing_periods b WHERE b.rental_id = r.id AND b.state = 'closing')`;

export async function problems(q: Q, now: Date): Promise<Problem[]> {
  return (await q.query<Problem>(`${SQL} ORDER BY x.since LIMIT 500`, [now, LIVE_STATES])).rows;
}

export async function problemSummary(q: Q, now: Date): Promise<{ waiting: number; oldest: Date | null }> {
  return (await q.query<{ waiting: number; oldest: Date | null }>(`SELECT count(*)::int AS waiting, min(p.since) AS oldest FROM (${SQL}) p`, [now, LIVE_STATES])).rows[0]!;
}
