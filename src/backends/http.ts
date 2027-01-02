import type { TokenSource } from '../oauth.js';
import {
  type Backend, BackendError, type Capacity, type BackendExport, type BackendRental, type BackendState, type BuildInfo, type Endpoint, type Game, type Image, UPDATE_PHASES, type UpdateInfo, type UsageRecord,
} from './types.js';

const STATES: BackendState[] = ['pending', 'running', 'suspended', 'failed', 'deleted'];
const MAX_TEXT = 1024 * 1024;
type Json = Record<string, unknown>;
const text = (v: unknown, max = 1000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const port = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65_536;
const HOST = /^[A-Za-z0-9.:-]{1,253}$/;

/** Only well-formed http(s) links ever reach a page. */
function link(v: unknown): Endpoint[] {
  try {
    const u = new URL(String(v));
    return u.protocol === 'https:' || u.protocol === 'http:' ? [{ kind: 'https', url: u.toString() }] : [];
  } catch {
    return [];
  }
}

/** Endpoints are a list. The older single object ({url}) is still read, because game-lobbies sends it. */
export function parseEndpoints(v: unknown): Endpoint[] {
  if (!v || typeof v !== 'object') return [];
  const list = Array.isArray(v) ? v : [{ kind: 'https', ...(v as Json) }];
  return list.slice(0, 20).flatMap((raw): Endpoint[] => {
    const e = (raw ?? {}) as Json;
    if (e.kind === 'https') return link(e.url);
    if (typeof e.host !== 'string' || !HOST.test(e.host) || !port(e.port)) return [];
    if (e.kind === 'ssh') {
      const user = /^[a-z_][a-z0-9_-]{0,31}$/.test(String(e.user)) ? String(e.user) : 'student';
      return [{ kind: 'ssh', host: e.host, port: e.port, user, command: text(e.command, 500) || `ssh -p ${e.port} ${user}@${e.host}` }];
    }
    return e.kind === 'tcp' || e.kind === 'udp' ? [{ kind: e.kind, host: e.host, port: e.port }] : [];
  });
}

const COMMIT = /^[0-9a-f]{7,64}$/;
export function parseUpdate(raw: unknown): UpdateInfo | undefined {
  if (!raw || typeof raw !== 'object' || typeof (raw as Json).auto !== 'boolean') return undefined;
  const u = raw as Json;
  const commit = (v: unknown) => (typeof v === 'string' && COMMIT.test(v) ? v : null);
  const at = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  const failed = (u.failed && typeof u.failed === 'object' ? u.failed : {}) as Json;
  return {
    auto: u.auto as boolean, phase: UPDATE_PHASES.find((p) => p === u.phase) ?? null, running_commit: commit(u.running_commit), updated_at: at(u.updated_at), checked_at: at(u.checked_at),
    failed: commit(failed.commit) || text(failed.reason) ? { commit: commit(failed.commit), reason: text(failed.reason, 300) } : null,
  };
}

function parseRental(id: string, j: Json): BackendRental {
  if (!STATES.includes(j.state as BackendState)) throw new BackendError(502, 'bad_answer', `unknown state ${text(j.state, 40)}`);
  const update = parseUpdate(j.update);
  const rawRest = j.restricted && typeof j.restricted === 'object' ? j.restricted as Json : undefined;
  const restricted = rawRest && text(rawRest.kind, 40)
    ? { kind: text(rawRest.kind, 40), since: text(rawRest.since, 40) || new Date().toISOString(), ...(rawRest.facts && typeof rawRest.facts === 'object' ? { facts: rawRest.facts as Record<string, unknown> } : {}) }
    : undefined;
  return { ...(update ? { update } : {}), ...(restricted ? { restricted } : {}), rental_id: id, state: j.state as BackendState, endpoints: parseEndpoints(j.endpoints), message: text(j.message), ...(text(j.reason, 40) ? { reason: text(j.reason, 40) } : {}) };
}

function parseExport(j: Json): BackendExport {
  // game-lobbies says "status", the others say "state".
  const state = (j.state ?? j.status) as BackendExport['state'];
  if (typeof j.export_id !== 'string' || !['running', 'ready', 'failed', 'empty'].includes(state)) throw new BackendError(502, 'bad_answer', 'unreadable export status');
  return {
    export_id: j.export_id, state, message: text(j.message),
    ...(state === 'ready' ? { bucket: text(j.bucket, 200), key: text(j.key, 1000), bytes: Number(j.bytes ?? 0) } : {}),
  };
}

const IMAGE_ID = /^[a-z0-9][a-z0-9.-]{1,39}$/;
/** A line that does not keep to the contract is left out; an answer without a list is no answer. */
export function parseImages(j: Json): Image[] {
  if (!Array.isArray(j.items)) throw new BackendError(502, 'bad_answer', 'unreadable list of systems');
  const seen = new Set<string>();
  return (j.items as (Json | null)[]).slice(0, 50).flatMap((i): Image[] => {
    const id = text(i?.id, 60), name = text(i?.name, 60).trim();
    if (!IMAGE_ID.test(id) || !name || seen.has(id)) return [];
    seen.add(id);
    return [{ id, name, note: text(i?.note, 200).trim() }];
  });
}

export function parseCapacity(j: Json): Capacity {
  const state = text(j.state, 20);
  if (!['normal', 'busy', 'full'].includes(state)) throw new BackendError(502, 'bad_answer', 'unreadable capacity');
  const n = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
  return { state: state as Capacity['state'], used: n(j.used), total: n(j.total) || undefined };
}

const amount = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** Driver for a real backend over its internal API. Every call is idempotent on rental_id, so a retry is always safe. */
export function createHttpBackend(name: string, baseUrl: string, token: TokenSource, f: typeof fetch = fetch): Backend {
  const base = baseUrl.replace(/\/$/, '');

  async function request(method: string, path: string, body?: unknown): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      let raw: string;
      try {
        res = await f(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${await token(attempt > 0)}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          // The bearer token never follows a redirect.
          redirect: 'error',
          signal: AbortSignal.timeout(15_000),
        });
        if (Number(res.headers.get('content-length') ?? 0) > 20 * MAX_TEXT) throw new Error('answer too large');
        raw = await res.text();
      } catch (e) {
        if (e instanceof BackendError) throw e;
        throw new BackendError(503, 'unavailable', `${name} unreachable: ${(e as Error).message}`);
      }
      if (res.status === 401 && attempt === 0) continue;
      if (res.ok) return raw;
      let p: Json = {};
      try { p = JSON.parse(raw) as Json; } catch { /* not problem+json */ }
      throw new BackendError(res.status, text(p.code, 60) || (res.status >= 500 ? 'unavailable' : 'refused'),
        text(p.detail) || text(p.title) || `${name} answered HTTP ${res.status}`);
    }
  }

  async function json(method: string, path: string, body?: unknown): Promise<Json> {
    const raw = await request(method, path, body);
    try {
      return raw ? (JSON.parse(raw) as Json) : {};
    } catch {
      throw new BackendError(502, 'bad_answer', `${name} did not answer with JSON`);
    }
  }

  const at = (r: string, rest = '') => `/v1/rentals/${encodeURIComponent(r)}${rest}`;
  return {
    name,
    mode: 'http',
    put: async (r, body) => parseRental(r, await json('PUT', at(r), body)),
    get: async (r) => parseRental(r, await json('GET', at(r))),
    suspend: async (r) => { await json('POST', at(r, '/suspend')); },
    resume: async (r) => parseRental(r, await json('POST', at(r, '/resume'))),
    delete: async (r, permanent) => { await json('DELETE', at(r, permanent ? '?permanent=true' : '')); },
    usageNow: async (r) => {
      const j = await json('GET', at(r, '/usage'));
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : null);
      return { cpu_percent: n(j.cpu_percent), memory_percent: n(j.memory_percent) };
    },
    export: async (r) => parseExport(await json('POST', at(r, '/export'))),
    exportStatus: async (r, id) => parseExport(await json('GET', at(r, `/exports/${encodeURIComponent(id)}`))),
    async usage(since) {
      const j = await json('GET', `/v1/usage?since=${encodeURIComponent(since.toISOString())}`);
      const until = new Date(String(j.until));
      // Without the cursor, totals would be counted twice. Such an answer is not used at all.
      if (Number.isNaN(until.getTime()) || !Array.isArray(j.items)) throw new BackendError(502, 'no_cursor', `${name} usage has no "until" cursor`);
      const items = (j.items as Json[]).map((i): UsageRecord => ({
        rental_id: String(i.rental_id), seconds_running: Math.round(amount(i.seconds_running)), cpu_seconds: amount(i.cpu_seconds),
        memory_byte_seconds: amount(i.memory_byte_seconds), storage_bytes: amount(i.storage_bytes), egress_bytes: amount(i.egress_bytes),
      }));
      return { until, items };
    },
    restart: async (r) => { await json('POST', at(r, '/restart')); },
    patchEnv: async (r, patch) => { await json('PATCH', at(r, '/env'), patch); },
    logs: async (r, tail) => (await request('GET', at(r, `/logs?tail=${tail}`))).slice(-MAX_TEXT),
    async builds(r) {
      const j = await json('GET', at(r, '/builds'));
      return (Array.isArray(j.items) ? (j.items as Json[]) : []).slice(0, 50).map((b): BuildInfo => ({
        id: text(b.id, 64), state: text(b.state, 40), message: text(b.message), git_ref: text(b.git_ref, 200) || null, commit: text(b.commit_sha, 64) || null,
        root_dir: text(b.root_dir, 200) || null, stack: text(b.stack, 40) || null,
        started_at: text(b.started_at ?? b.created_at, 40) || null, finished_at: text(b.finished_at, 40) || null,
      }));
    },
    rebuild: async (r) => { await json('POST', at(r, '/builds')); },
    setAutoUpdate: async (r, enabled) => { await json('PUT', at(r, '/auto-update'), { enabled }); },
    setSshKey: async (r, key) => { await json('PUT', at(r, '/ssh-key'), { ssh_public_key: key }); },
    buildLog: async (r, b) => (await request('GET', at(r, `/builds/${encodeURIComponent(b)}/log`))).slice(-MAX_TEXT),
    async games() {
      const j = await json('GET', '/v1/games');
      return (Array.isArray(j.items) ? (j.items as Json[]) : []).slice(0, 50).map((g): Game => ({ id: text(g.id, 60), name: text(g.name, 60) })).filter((g) => g.id && g.name);
    },
    images: async () => parseImages(await json('GET', '/v1/images')),
    capacity: async () => parseCapacity(await json('GET', '/v1/capacity')),
  };
}
