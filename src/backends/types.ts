/** The core's view of a backend: the same few operations for a website, a machine and a game room (README, "How a platform is connected"). */
export type BackendState = 'pending' | 'running' | 'suspended' | 'failed' | 'deleted';

export interface PlanObject {
  cpu_millicores: number;
  memory_mib: number;
  storage_gib: number;
  max_processes: number;
  egress_mbps: number;
  max_runtime_seconds?: number;
  extra?: Record<string, unknown>;
}

export type Endpoint =
  | { kind: 'ssh'; host: string; port: number; user: string; command: string }
  | { kind: 'https'; url: string }
  | { kind: 'tcp' | 'udp'; host: string; port: number };

/** How full a platform is. total 0 or absent: it does not say. */
export interface Capacity {
  state: 'normal' | 'busy' | 'full';
  used?: number;
  total?: number;
}

export const UPDATE_PHASES = ['downloading', 'building', 'starting'] as const;
/** Hosting: how the app follows its repository. */
export interface UpdateInfo {
  auto: boolean;
  /** null: nothing is being updated. */
  phase: (typeof UPDATE_PHASES)[number] | null;
  running_commit: string | null;
  updated_at: string | null;
  checked_at: string | null;
  /** Why the newest commit is not online; the version before still runs. commit null: the repository itself is the problem. */
  failed: { commit: string | null; reason: string } | null;
}

export interface BackendRental {
  rental_id: string;
  state: BackendState;
  /** Why it is suspended: "idle" (nobody used it), "time_over" or "restricted". */
  reason?: string;
  /** Set when stopped automatically for confirmed abuse (mining, scanning). */
  restricted?: { kind: string; since: string; facts?: Record<string, unknown> } | null;
  endpoints: Endpoint[];
  message: string;
  /** Absent: this platform or this version of it does not follow repositories. */
  update?: UpdateInfo;
}

export interface UsageRecord {
  rental_id: string;
  seconds_running: number;
  cpu_seconds?: number;
  memory_byte_seconds?: number;
  storage_bytes?: number;
  egress_bytes?: number;
}

/** `until` is the backend's clock: store it and send it as the next `since`. */
export interface UsageAnswer {
  until: Date;
  items: UsageRecord[];
}

export interface BackendExport {
  export_id: string;
  /** empty: the backend holds nothing worth exporting. */
  state: 'running' | 'ready' | 'failed' | 'empty';
  message: string;
  bucket?: string;
  key?: string;
  bytes?: number;
}

export interface BuildInfo {
  id: string;
  state: string;
  message?: string;
  git_ref?: string | null;
  root_dir?: string | null;
  /** What hosting recognised: "vite", "flask", "dockerfile" ... */
  stack?: string | null;
  commit?: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface Game {
  id: string;
  name: string;
}

/** An operating system of linux-instances. */
export interface Image {
  id: string;
  name: string;
  note: string;
}

export interface EnvPatch {
  set: Record<string, string>;
  unset: string[];
}

export interface PutBody {
  owner_sub: string;
  plan: PlanObject;
  spec: Record<string, unknown>;
  /** A new rental is filled from this copy. */
  restore_from?: string;
}

/** Right now, in percent of the plan. null: it does not run, or there is no number yet. */
export interface LiveUsage {
  cpu_percent: number | null;
  memory_percent: number | null;
}

export interface Backend {
  readonly name: string;
  readonly mode: 'stub' | 'http' | 'off';
  put(rentalId: string, body: PutBody): Promise<BackendRental>;
  get(rentalId: string): Promise<BackendRental>;
  suspend(rentalId: string): Promise<void>;
  resume(rentalId: string): Promise<BackendRental>;
  /** permanent: the copies go too. Also for a rental that is deleted already. */
  delete(rentalId: string, permanent?: boolean): Promise<void>;
  usageNow(rentalId: string): Promise<LiveUsage>;
  export(rentalId: string): Promise<BackendExport>;
  exportStatus(rentalId: string, exportId: string): Promise<BackendExport>;
  usage(since: Date): Promise<UsageAnswer>;
  // Optional endpoints: a backend without them answers 404 or 501.
  restart(rentalId: string): Promise<void>;
  patchEnv(rentalId: string, patch: EnvPatch): Promise<void>;
  logs(rentalId: string, tail: number): Promise<string>;
  builds(rentalId: string): Promise<BuildInfo[]>;
  /** Builds the newest commit of the same source; the running version stays until it is ready. */
  rebuild(rentalId: string): Promise<void>;
  /** hosting: look for new commits by itself, or not. */
  setAutoUpdate(rentalId: string, enabled: boolean): Promise<void>;
  /** linux-instances: replaces the key of the order; keys the member added by hand stay. */
  setSshKey(rentalId: string, key: string): Promise<void>;
  buildLog(rentalId: string, buildId: string): Promise<string>;
  /** game-lobbies: what the rental form may offer. */
  games(): Promise<Game[]>;
  /** linux-instances: the systems it really has, in display order. */
  images(): Promise<Image[]>;
  capacity(): Promise<Capacity>;
}

/** What each backend offers beyond the common lifecycle; the portal shows only these. */
export const FEATURES: Record<string, { logs: boolean; builds: boolean; env: boolean; restart: boolean; source: boolean }> = {
  hosting: { logs: true, builds: true, env: true, restart: true, source: true },
  'linux-instances': { logs: false, builds: false, env: false, restart: true, source: false },
  'game-lobbies': { logs: false, builds: false, env: false, restart: false, source: false },
};

/** Not about this request: our token, a time-out or a rate limit. Trying again later can work. */
const RETRY_4XX = new Set([401, 403, 408, 425, 429]);

export class BackendError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
  /** The backend refused this request itself: do not repeat it unchanged. */
  get terminal(): boolean {
    return this.status >= 400 && this.status < 500 && !RETRY_4XX.has(this.status) || this.status === 501;
  }
}
