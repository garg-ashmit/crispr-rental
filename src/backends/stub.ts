import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { type Backend, BackendError, type BackendRental, type BackendState, type Endpoint } from './types.js';

/**
 * STUB backend with the same operations as a real one (types.ts), in this process, so the core can be built and shown before the real backends are live.
 * Simulates provisioning: a new rental is "pending" for provisionSeconds, then "running" with made-up but realistic endpoints.
 * A name starting with "fail" (site or lobby name) simulates a failed provisioning. State lives in schema backend_stub.
 * Nothing is created anywhere: no containers, no namespaces, no machines.
 */
export function createStubBackend(name: string, pool: Db, opts: { provisionSeconds: number; appsDomain?: string; now?: () => Date }): Backend {
  const now = opts.now ?? (() => new Date());

  interface Row {
    rental_id: string; owner_sub: string; spec: Record<string, unknown>; state: BackendState; ready_at: Date; created_at: Date; updated_at: Date;
  }

  function endpoints(id: string, spec: Record<string, unknown>): Endpoint[] {
    const short = id.slice(0, 8);
    if (name === 'hosting') return [{ kind: 'https', url: `https://${String(spec.app ?? `site-${short}`)}.${opts.appsDomain ?? 'apps.example.test'}` }];
    if (name === 'linux-instances') {
      const port = 22000 + (parseInt(short, 16) % 1000);
      return [{ kind: 'ssh', host: 'instances.example.org', port, user: 'student', command: `ssh -p ${port} student@instances.example.org` }];
    }
    return [{ kind: 'https', url: `https://games.example.org/l/${short.toUpperCase()}` }];
  }

  const MESSAGE: Record<BackendState, string> = {
    pending: 'Getting it ready (simulated).',
    running: 'Running (simulated by the stub backend, nothing is really deployed).',
    suspended: 'Stopped. Your data is kept.',
    failed: 'Provisioning failed (simulated failure).',
    deleted: 'Deleted.',
  };
  const view = (r: Row): BackendRental => ({
    rental_id: r.rental_id, state: r.state, message: MESSAGE[r.state], endpoints: r.state === 'running' ? endpoints(r.rental_id, r.spec) : [],
  });

  async function setState(id: string, from: BackendState[], to: BackendState): Promise<void> {
    const { rowCount } = await pool.query('UPDATE backend_stub.rentals SET state = $3, updated_at = $4 WHERE rental_id = $1 AND state = ANY($2)', [id, from, to, now()]);
    if (!rowCount) return;
    await pool.query('UPDATE backend_stub.runs SET ended_at = $2 WHERE rental_id = $1 AND ended_at IS NULL', [id, now()]);
    if (to === 'running') await pool.query('INSERT INTO backend_stub.runs (rental_id, started_at) VALUES ($1, $2)', [id, now()]);
  }

  async function load(id: string): Promise<Row> {
    const read = async () => (await pool.query<Row>('SELECT * FROM backend_stub.rentals WHERE rental_id = $1 AND backend = $2', [id, name])).rows[0];
    const r = await read();
    if (!r) throw new BackendError(404, 'unknown_rental', 'No such rental');
    // Lazy provisioning: once ready_at passed, the rental is running (or failed for "fail*" names).
    if (r.state === 'pending' && now() >= r.ready_at) {
      const failing = [r.spec.app, r.spec.name].some((v) => typeof v === 'string' && v.startsWith('fail'));
      await setState(id, ['pending'], failing ? 'failed' : 'running');
      return (await read())!;
    }
    return r;
  }
  const existing = async (id: string): Promise<Row> => {
    const r = await load(id);
    if (r.state === 'deleted') throw new BackendError(409, 'rental_deleted', 'This rental was deleted');
    return r;
  };

  return {
    name,
    mode: 'stub',
    async put(id, body) {
      const { env: _secret, ...spec } = body.spec; // never stored, like in the real backend
      const t = now();
      const ready = new Date(t.getTime() + opts.provisionSeconds * 1000);
      await pool.query(
        `INSERT INTO backend_stub.rentals (rental_id, backend, owner_sub, plan, spec, state, ready_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $7) ON CONFLICT (rental_id) DO NOTHING`,
        [id, name, body.owner_sub, body.plan, spec, ready, t]);
      await existing(id);
      // Like hosting: a repeated PUT after a failure tries again.
      await pool.query(
        `UPDATE backend_stub.rentals SET plan = $2, spec = $3, updated_at = $4, ready_at = CASE WHEN state = 'failed' THEN $5 ELSE ready_at END,
                state = CASE WHEN state = 'failed' THEN 'pending' ELSE state END WHERE rental_id = $1`, [id, body.plan, spec, t, ready]);
      return view(await load(id));
    },
    get: async (id) => view(await load(id)),
    async suspend(id) {
      await existing(id);
      await setState(id, ['pending', 'running', 'failed'], 'suspended');
    },
    async resume(id) {
      await existing(id);
      await setState(id, ['suspended'], 'running');
      return view(await load(id));
    },
    async usageNow(id) {
      const r = await existing(id);
      const n = parseInt(id.slice(0, 4), 16);
      return r.state === 'running' ? { cpu_percent: 5 + (n % 60), memory_percent: 30 + (n % 67) } : { cpu_percent: null, memory_percent: null };
    },
    async delete(id) {
      await setState(id, ['pending', 'running', 'suspended', 'failed'], 'deleted');
    },
    async export(id) {
      await existing(id);
      if (name === 'game-lobbies') return { export_id: randomUUID(), state: 'empty', message: 'A web-game lobby has no files to export.' };
      return { export_id: randomUUID(), state: 'running', message: 'Packing your files (simulated).' };
    },
    exportStatus: async (id, exportId) => ({
      export_id: exportId, state: 'ready', message: 'The export is ready (simulated: there is no real file).',
      bucket: 'exports', key: `dev/${name}/${id}/${exportId}.tar.gz`, bytes: 1024,
    }),
    async usage(since) {
      const until = now();
      const { rows } = await pool.query<{ rental_id: string; s: string; gib: string }>(
        `SELECT r.rental_id, r.plan->>'storage_gib' AS gib,
                sum(greatest(0, extract(epoch FROM least(coalesce(u.ended_at, $3), $3) - greatest(u.started_at, $2)))) AS s
           FROM backend_stub.runs u JOIN backend_stub.rentals r USING (rental_id)
          WHERE r.backend = $1 AND u.started_at < $3 AND coalesce(u.ended_at, $3) > $2 GROUP BY 1, 2`, [name, since, until]);
      return { until, items: rows.map((r) => ({ rental_id: r.rental_id, seconds_running: Math.round(Number(r.s)), storage_bytes: Number(r.gib) * 1024 ** 3 })) };
    },
    restart: async (id) => { await existing(id); },
    patchEnv: async (id) => { await existing(id); },
    async logs(id) {
      const r = await existing(id);
      return `${r.updated_at.toISOString()} simulated log: the stub backend runs nothing\n${r.updated_at.toISOString()} listening on port 8080\n`;
    },
    async builds(id) {
      const r = await existing(id);
      return [{
        id: r.rental_id, state: r.state === 'pending' ? 'running' : r.state === 'failed' ? 'failed' : 'succeeded', message: 'Simulated build.',
        git_ref: (r.spec.git_ref as string | undefined) ?? null, commit: null, root_dir: (r.spec.root_dir as string | undefined) ?? null, stack: 'dockerfile', started_at: r.created_at.toISOString(),
        finished_at: r.state === 'pending' ? null : r.ready_at.toISOString(),
      }];
    },
    rebuild: async (id) => { await existing(id); },
    buildLog: async (id) => { await existing(id); return 'simulated build log\nstep 1: clone\nstep 2: build\nstep 3: done\n'; },
    games: async () => [{ id: 'campus-claim', name: 'Campus Claim' }],
    capacity: async () => {
      const used = (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM backend_stub.rentals WHERE backend = $1 AND state IN ('pending', 'running')`, [name])).rows[0]!.n;
      return { state: 'normal', used };
    },
    images: async () => [
      { id: 'ubuntu-24.04', name: 'Ubuntu 24.04 LTS', note: 'A good first choice. Installs security updates by itself.' },
      { id: 'debian-12', name: 'Debian 12', note: 'Calm and stable. Installs security updates by itself.' },
      { id: 'archlinux', name: 'Arch Linux', note: 'Always the newest versions. Update it yourself: sudo pacman -Syu.' },
    ],
  };
}
