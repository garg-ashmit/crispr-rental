import { UUID } from './types.js';
import type { Rentals } from './service.js';

const MAX_BYTES = 5 * 1024 * 1024;

/**
 * "Download my data": everything this service knows about one person, and nothing about anybody else. No keys, no values of variables (they are not here
 * at all), no notes of admins. Large files are only named, with the page where the person downloads them.
 */
export async function exportPerson(rentals: Rentals, sub: string, publicUrl: string): Promise<{ app: string; made_at: string; schema: number; data: Record<string, unknown>; files: unknown[] }> {
  const { pool, now } = rentals.k;
  const out = { app: 'rentals', made_at: now().toISOString(), schema: 1, data: {} as Record<string, unknown>, files: [] as unknown[] };
  if (!UUID.test(sub)) return out;
  const q = async (sql: string, ...more: unknown[]) => (await pool.query(sql, [sub, ...more])).rows as Record<string, unknown>[];
  const [list, periods, copies, queue, hours, listings, reports, person] = await Promise.all([
    q(`SELECT r.id, r.kind, p.name AS plan, r.label AS name, r.spec, r.state, coalesce(r.resources, p.resources) AS resources, coalesce(r.price_per_period, p.display_tokens_per_period) AS tokens_per_period, coalesce(r.period, p.period) AS period,
              r.env_names AS variable_names, r.created_at, r.started_at, r.active_until, r.stopped_at, r.stop_reason, r.kept_until, r.deleted_at
         FROM rentals r JOIN plans p ON p.id = r.plan_id WHERE r.owner_sub = $1 ORDER BY r.created_at DESC LIMIT 2000`),
    q(`SELECT b.rental_id, b.n, b.state, b.quantity AS units, b.started_at, b.ends_at FROM billing_periods b JOIN rentals r ON r.id = b.rental_id WHERE r.owner_sub = $1 ORDER BY b.created_at DESC LIMIT 5000`),
    q(`SELECT x.id, x.rental_id, x.bytes, x.finished_at, x.object_key, r.label FROM rental_exports x JOIN rentals r ON r.id = x.rental_id WHERE r.owner_sub = $1 AND x.state = 'ready' AND x.finished_at > $2`, new Date(now().getTime() - 7 * 86_400_000)),
    q('SELECT q.backend, q.label AS name, p.name AS plan, q.state, q.created_at FROM queue_entries q LEFT JOIN plans p ON p.id = q.plan_id WHERE q.owner_sub = $1 ORDER BY q.seq DESC LIMIT 500'),
    q(`SELECT CASE WHEN scope LIKE 'free:%' THEN 'free' ELSE substr(scope, 8) END AS counts_for, week_start, seconds::int AS seconds FROM running_hours WHERE owner_sub = $1 ORDER BY week_start DESC LIMIT 500`),
    q(`SELECT l.kind, l.rental_id, v.title, v.description, v.category, v.players, v.systems, v.how_to_run, v.source_url, v.external_url, v.server_address, v.state, v.reason, v.created_at, v.decided_at,
              (SELECT json_agg(json_build_object('name', f.name, 'bytes', f.bytes)) FROM listing_files f WHERE f.version_id = v.id) AS files
         FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE l.owner_sub = $1 ORDER BY v.seq DESC LIMIT 500`),
    q('SELECT target, category, detail, state, created_at FROM abuse_reports WHERE reporter_sub = $1 ORDER BY created_at DESC LIMIT 500'),
    q('SELECT stage_name, real_name FROM people WHERE sub = $1'),
  ]);
  const rentalsOut = list.map(({ spec, ...r }) => {
    // Only what the person entered and can read; the SSH key is public, but it is a key.
    const { ssh_public_key: _key, ...source } = (spec ?? {}) as Record<string, unknown>;
    return { ...r, source, periods: periods.filter((p) => p.rental_id === r.id).map(({ rental_id: _id, ...p }) => p) };
  });
  if (list.length || queue.length || hours.length || listings.length || reports.length || person.length) out.data = { person: person[0] ?? null, rentals: rentalsOut, queue, running_hours: hours, listings, reports_sent: reports };
  out.files = copies.map((x) => ({
    name: `${String(x.label)}-${(x.finished_at as Date).toISOString().slice(0, 10)}${/\.tar\.(gz|zst)$|\.zip$/.exec(String(x.object_key))?.[0] ?? ''}`, bytes: Number(x.bytes ?? 0),
    expires_at: new Date((x.finished_at as Date).getTime() + 7 * 86_400_000).toISOString(), page: `${publicUrl}/rentals`,
  }));
  // Never more than agreed: the oldest rentals go first, and the file says so.
  while (Buffer.byteLength(JSON.stringify(out)) > MAX_BYTES && rentalsOut.length) {
    rentalsOut.splice(Math.floor(rentalsOut.length / 2));
    out.data.shortened = true;
  }
  return out;
}
