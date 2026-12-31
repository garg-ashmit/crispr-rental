import type { TokenSource } from './oauth.js';
import { HttpProblem } from './problem.js';

/** The shared Minecraft server, through game-lobbies. A password only passes through: it is in no object that is kept, in no log and in no error. */
export interface MinecraftStatus { online: number; max: number; version: string; tps: number; mspt: number; cpu_percent: number | null; memory_percent: number | null }
export interface MinecraftPlayer { name: string; banned: boolean; banned_until?: number | null; ban_reason?: string; has_password: boolean }
export interface Minecraft {
  /** undefined: the server does not answer. */
  status(): Promise<MinecraftStatus | undefined>;
  /** null: no account yet. */
  player(sub: string): Promise<MinecraftPlayer | null>;
  create(sub: string, name: string, password: string): Promise<void>;
  setPassword(sub: string, password: string): Promise<void>;
}

const num = (v: unknown, max = 1e6): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : 0);
const down = () => new HttpProblem(503, 'game_server_unavailable', 'The game server is not available', 'Please try again later.');

export function createMinecraft(baseUrl: string, token: TokenSource, f: typeof fetch = fetch): Minecraft {
  const call = async (method: string, path: string, body?: object): Promise<{ status: number; json: Record<string, unknown> }> => {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await f(`${baseUrl}/v1/minecraft${path}`, {
          method, headers: { authorization: `Bearer ${await token(attempt > 0)}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw down(); // without the reason: it could repeat the request
      }
      if (res.status === 401 && attempt === 0) continue;
      const json = await res.json().catch(() => ({})) as Record<string, unknown>;
      return { status: res.status, json };
    }
  };
  const write = async (method: string, path: string, body: object) => {
    const r = await call(method, path, body);
    if (r.status < 300) return;
    if (r.status === 409) throw new HttpProblem(409, 'name_taken', 'This player name is not available', 'Choose another stage name in the account settings of Crispr One.');
    if (r.status === 400) throw new HttpProblem(400, 'invalid_request', 'Please check the form', String(r.json.code) === 'bad_name' ? 'Your stage name cannot be used as a player name.' : 'The password needs 8 to 72 characters without spaces.');
    throw down();
  };
  let last: { at: number; answer: Promise<MinecraftStatus | undefined> } | undefined;
  return {
    status() {
      // One question every 5 seconds, for all visitors together.
      if (last && Date.now() - last.at < 5000) return last.answer;
      const answer = call('GET', '/status').then((r) => (r.status !== 200 ? undefined : {
        online: num(r.json.online), max: num(r.json.max), version: String(r.json.version ?? '').slice(0, 20), tps: num(r.json.tps, 20), mspt: num(r.json.mspt), cpu_percent: r.json.cpu_percent == null ? null : num(r.json.cpu_percent, 100), memory_percent: r.json.memory_percent == null ? null : num(r.json.memory_percent, 100),
      }), () => undefined);
      last = { at: Date.now(), answer };
      return answer;
    },
    async player(sub) {
      const r = await call('GET', `/players/${encodeURIComponent(sub)}`);
      if (r.status === 404) return null;
      if (r.status !== 200) throw down();
      const until = r.json.banned_until;
      return { name: String(r.json.name ?? '').slice(0, 40), banned: r.json.banned === true, banned_until: typeof until === 'number' ? until : null, ban_reason: String(r.json.ban_reason ?? '').slice(0, 200), has_password: r.json.has_password !== false };
    },
    create: (sub, name, password) => write('PUT', `/players/${encodeURIComponent(sub)}`, { name, password }),
    setPassword: (sub, password) => write('PUT', `/players/${encodeURIComponent(sub)}/password`, { password }),
  };
}

/** For a developer's machine: remembers names, forgets passwords at once. */
export function createStubMinecraft(): Minecraft {
  const players = new Map<string, string>();
  return {
    status: async () => ({ online: 18, max: 50, version: '26.3', tps: 20, mspt: 19, cpu_percent: 38, memory_percent: 46 }),
    player: async (sub) => (players.has(sub) ? { name: players.get(sub)!, banned: false, has_password: true } : null),
    create: async (sub, name) => { if ([...players.values()].some((n) => n.toLowerCase() === name.toLowerCase())) throw new HttpProblem(409, 'name_taken', 'This player name is not available'); players.set(sub, name); },
    setPassword: async () => undefined,
  };
}
