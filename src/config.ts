/** Environment configuration (12-factor). Secrets come only from the environment. */
export type BackendName = 'hosting' | 'linux-instances' | 'game-lobbies';
export const BACKENDS: BackendName[] = ['hosting', 'linux-instances', 'game-lobbies'];

/** off: this platform is not connected (yet). Its plans are hidden and nothing can be rented there. */
export type BackendMode = 'stub' | 'http' | 'off';

export interface BackendConfig {
  mode: BackendMode;
  /** http mode: internal base URL of the backend. */
  url?: string;
}

export interface Config {
  service: string;
  /** Which address to listen on. In a container: all of them, the container decides who reaches it. */
  host: string;
  port: number;
  logLevel: string;
  databaseUrl: string;
  publicUrl: string;
  cookieSecure: boolean;
  /** Anything but a developer's own machine: no stand-ins, https, second factor. */
  production: boolean;
  oidc: { issuer: string; clientId: string; clientSecret?: string; scopes: string; audience: string };
  /** Where this SERVER reaches Crispr One. Browsers always use the issuer. */
  identityUrl?: string;
  /** Push to deploy: the public address of Campus Git and the secret it signs with. Both or neither. */
  push?: { gitUrl: string; secret: string };
  adminRequireMfa: boolean;
  tokenExemptRoles: string[];
  ledger: {
    mode: 'stub' | 'http';
    url?: string;
    clientId: string;
    clientSecret?: string;
    tokenUrl?: string;
    stubStartBalance: number;
  };
  backends: Record<BackendName, BackendConfig>;
  backendAuth: { tokenUrl?: string; clientId: string; clientSecret?: string; audience: string };
  stubProvisionSeconds: number;
  lifecycleIntervalMs: number;
  expiringFraction: number;
  limits: { maxActivePerUser: number; maxCreatesPerHour: number; cpuMillicores: number; memoryMib: number; storageGib: number; reportsPerHour: number };
  provisionTimeoutSeconds: number;
  rentalsPaused: boolean;
  /** Extra time after the last paid period when the balance is empty, as a part of one period. */
  graceFraction: number;
  stoppedKeepDays: number;
  failedKeepDays: number;
  autoExport: boolean;
  restoreBackends: BackendName[];
  meteringIntervalMs: number;
  usageKeepDays: number;
  /** Names the environment part of object keys: <env>/<backend>/<rental_id>/... */
  envName: string;
  /** Signs download links for finished exports. Unset: exports are off, nothing offers them and no last copy is made before a delete. */
  s3?: { endpoint: string; region: string; accessKey: string; secretKey: string; exportsBucket: string; forcePathStyle: boolean };
  /** Game files of listings: a bucket of our own, with a key that may write there. Together with the scanner, or not at all. */
  uploads?: { endpoint: string; region: string; accessKey: string; secretKey: string; bucket: string; forcePathStyle: boolean };
  clamav?: { host: string; port: number };
  eventsQueue: string;
  links: [string, string][];
  displayTz: string;
  weekTz: string;
  appsDomain: string;
  templateUrl?: string;
  gamesUrl?: string;
  siteSleepMinutes?: number;
  linuxSleepMinutes?: number;
  dataExport: boolean;
  /** The address players type. Unset: no page about the server. */
  minecraftAddress?: string;
  createdBy?: string;
  repoUrl?: string;
  /** declare: make our queues ourselves. The shared broker's operator makes them; only a laptop's broker needs it. */
  amqp: { url?: string; exchange: string; dlx: string; declare: boolean };
  outboxRetentionDays: number;
}

function req(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`missing environment variable ${k}`);
  return v;
}
const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : ['1', 'true', 'yes'].includes(v.toLowerCase()));

/** Top bar links: PORTAL_LINKS='[["Crispr One","https://one.example/"], ...]'. */
const DEV_LINKS: [string, string][] = [
  ['Crispr One', 'http://localhost:18080/'], ['Content', 'http://localhost:18100/'], ['Git', 'http://localhost:18300/'],
  ['Rentals', 'http://localhost:18400/'], ['Games', 'http://localhost:18500/'],
];
function links(raw: string | undefined): [string, string][] {
  if (!raw) return DEV_LINKS;
  const v = JSON.parse(raw) as unknown;
  if (!Array.isArray(v) || !v.every((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && /^https?:\/\//.test(String(x[1])))) {
    throw new Error('PORTAL_LINKS must be a JSON list of [name, url]');
  }
  return v as [string, string][];
}

function appsDomain(v: string): string {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v)) throw new Error('APPS_DOMAIN must be a domain name such as apps.example.org');
  return v;
}

const LOCAL = ['localhost', '127.0.0.1', '[::1]'];
const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);
/** rentals.example.org -> example.org: what our own pages share, and where their cookies could be set from. */
const site = (url: string) => { const h = new URL(url).hostname, rest = h.slice(h.indexOf('.') + 1); return rest.includes('.') ? rest : h; };

/** Everything a real deployment must not have. All problems at once, names only, never a value that may be secret. */
function productionProblems(c: Config, env: NodeJS.ProcessEnv): string[] {
  const bad: string[] = [];
  const need = (ok: unknown, text: string) => { if (!ok) bad.push(text); };
  const https = (v: string) => v.startsWith('https://') && !under(new URL(v).hostname, 'localhost');
  need(c.envName !== 'dev', 'ENV_NAME must not be dev');
  need(https(c.publicUrl), 'PUBLIC_URL must be an https address');
  need(c.cookieSecure, 'COOKIE_SECURE must not be off');
  need(https(c.oidc.issuer), 'OIDC_ISSUER must be the https address of Crispr One (no stand-in login)');
  need(c.oidc.clientId !== c.ledger.clientId, 'OIDC_CLIENT_ID (people) and LEDGER_CLIENT_ID (this service) must be two different clients');
  need(c.identityUrl, 'IDENTITY_URL is required');
  need(c.adminRequireMfa, 'ADMIN_REQUIRE_MFA must not be off');
  need(c.ledger.mode === 'http', 'LEDGER_MODE must be http (the stub charges nobody)');
  need(c.ledger.url, 'LEDGER_URL is required');
  need(c.ledger.clientSecret, 'LEDGER_CLIENT_SECRET is required');
  need(c.amqp.url, 'AMQP_URL is required (without it closed accounts are not deleted here)');
  need(!c.amqp.declare, 'AMQP_DECLARE must be off (the message system makes the queues)');
  need(env.PORTAL_LINKS, 'PORTAL_LINKS is required');
  for (const b of BACKENDS) {
    const key = b.toUpperCase().replace(/-/g, '_');
    need(c.backends[b].mode !== 'stub', `BACKEND_${key}_MODE must be http or off`);
    // These two are on other machines. game-lobbies shares the machine and its private Docker network.
    if (b !== 'game-lobbies' && c.backends[b].mode === 'http') need(c.backends[b].url!.startsWith('https://'), `BACKEND_${key}_URL must be https`);
  }
  if (BACKENDS.some((b) => c.backends[b].mode === 'http')) need(c.backendAuth.clientSecret, 'BACKEND_CLIENT_SECRET is required');
  if (c.backends.hosting.mode === 'http') {
    // Student sites run a stranger's scripts. On a neighbour of our own address these could set cookies for it and look like us.
    const ours = [c.publicUrl, c.oidc.issuer, ...c.links.map(([, u]) => u)].map(site);
    // The one exception is exactly "students." below our own domain. Our cookies carry __Host-, which a neighbour cannot set, and every form its own token.
    const separate = !['localhost', ...ours].some((d) => under(c.appsDomain, d) || under(d, c.appsDomain));
    need(env.APPS_DOMAIN && (separate || ours.some((d) => c.appsDomain === `students.${d}`)), 'APPS_DOMAIN must be a separate domain for student sites, or exactly students.<our domain>');
  }
  return bad;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = (env.PUBLIC_URL || 'http://localhost:18400').replace(/\/$/, '');
  const envName = env.ENV_NAME || 'dev';
  // Forgetting one setting must not open the door: it is a development copy only when both say so.
  const production = envName !== 'dev' || !LOCAL.includes(new URL(publicUrl).hostname);
  const ledgerMode = (env.LEDGER_MODE || 'stub') as 'stub' | 'http';
  if (!['stub', 'http'].includes(ledgerMode)) throw new Error('LEDGER_MODE must be stub or http');
  const backends = {} as Record<BackendName, BackendConfig>;
  for (const b of BACKENDS) {
    const key = b.toUpperCase().replace(/-/g, '_');
    const mode = (env[`BACKEND_${key}_MODE`] || (production ? 'off' : 'stub')) as BackendMode;
    if (!['stub', 'http', 'off'].includes(mode)) throw new Error(`BACKEND_${key}_MODE must be http, off or stub`);
    backends[b] = { mode, url: env[`BACKEND_${key}_URL`] || undefined };
    if (mode === 'http' && !backends[b].url) throw new Error(`BACKEND_${key}_URL is required in http mode`);
  }
  if (!!env.PUSH_WEBHOOK_SECRET !== !!env.CAMPUS_GIT_URL) throw new Error('PUSH_WEBHOOK_SECRET and CAMPUS_GIT_URL belong together: set both or neither');
  if (env.PUSH_WEBHOOK_SECRET && env.PUSH_WEBHOOK_SECRET.length < 32) throw new Error('PUSH_WEBHOOK_SECRET must have at least 32 characters');
  const config: Config = {
    production,
    service: 'rental-service',
    host: env.LISTEN_HOST || '0.0.0.0',
    port: num(env.PORT, 18400),
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl: req(env, 'DATABASE_URL'),
    publicUrl,
    cookieSecure: bool(env.COOKIE_SECURE, publicUrl.startsWith('https://')),
    oidc: {
      issuer: req(env, 'OIDC_ISSUER').replace(/\/$/, ''),
      clientId: env.OIDC_CLIENT_ID || 'rental-portal',
      clientSecret: env.OIDC_CLIENT_SECRET || undefined,
      scopes: env.OIDC_SCOPES ?? 'openid profile email roles',
      audience: env.OIDC_AUDIENCE || 'urn:crisper:api',
    },
    identityUrl: env.IDENTITY_URL?.replace(/\/$/, '') || undefined,
    push: env.PUSH_WEBHOOK_SECRET && env.CAMPUS_GIT_URL ? { gitUrl: env.CAMPUS_GIT_URL.replace(/\/$/, ''), secret: env.PUSH_WEBHOOK_SECRET } : undefined,
    adminRequireMfa: bool(env.ADMIN_REQUIRE_MFA, true),
    tokenExemptRoles: (env.TOKEN_EXEMPT_ROLES ?? 'teacher').split(',').map((s) => s.trim()).filter(Boolean),
    ledger: {
      mode: ledgerMode,
      url: env.LEDGER_URL || undefined,
      clientId: env.LEDGER_CLIENT_ID ?? 'rental-service',
      clientSecret: env.LEDGER_CLIENT_SECRET || undefined,
      tokenUrl: env.LEDGER_TOKEN_URL || undefined,
      stubStartBalance: num(env.LEDGER_STUB_START_BALANCE, 100),
    },
    backends,
    backendAuth: {
      tokenUrl: env.BACKEND_TOKEN_URL || undefined,
      clientId: env.BACKEND_CLIENT_ID ?? 'rental-service',
      clientSecret: env.BACKEND_CLIENT_SECRET || undefined,
      audience: env.BACKEND_AUDIENCE ?? 'urn:crisper:rental',
    },
    stubProvisionSeconds: num(env.STUB_PROVISION_SECONDS, 8),
    lifecycleIntervalMs: num(env.LIFECYCLE_INTERVAL_MS, 3000),
    expiringFraction: num(env.EXPIRING_FRACTION, 0.25),
    limits: {
      maxActivePerUser: num(env.MAX_ACTIVE_RENTALS_PER_USER, 3), maxCreatesPerHour: num(env.MAX_RENTALS_CREATED_PER_HOUR, 10),
      cpuMillicores: num(env.MAX_CPU_MILLICORES_PER_USER, 4000), memoryMib: num(env.MAX_MEMORY_MIB_PER_USER, 4096),
      storageGib: num(env.MAX_STORAGE_GIB_PER_USER, 40), reportsPerHour: num(env.MAX_ABUSE_REPORTS_PER_HOUR, 5),
    },
    provisionTimeoutSeconds: num(env.PROVISION_TIMEOUT_SECONDS, 1800),
    rentalsPaused: bool(env.RENTALS_PAUSED, false),
    graceFraction: num(env.GRACE_FRACTION, 0.25),
    stoppedKeepDays: num(env.STOPPED_KEEP_DAYS, 7),
    failedKeepDays: num(env.FAILED_KEEP_DAYS, 3),
    autoExport: bool(env.AUTO_EXPORT_BEFORE_DELETE, true),
    restoreBackends: BACKENDS.filter((b) => (env.RESTORE_FROM_COPY ?? (production ? '' : 'hosting,linux-instances')).split(',').map((x) => x.trim()).includes(b)),
    meteringIntervalMs: num(env.METERING_INTERVAL_MS, 300_000),
    usageKeepDays: num(env.USAGE_KEEP_DAYS, 90),
    envName,
    s3: env.S3_ENDPOINT
      ? {
        endpoint: env.S3_ENDPOINT, region: env.S3_REGION || 'garage', accessKey: req(env, 'S3_ACCESS_KEY'), secretKey: req(env, 'S3_SECRET_KEY'),
        exportsBucket: env.S3_EXPORTS_BUCKET || 'exports', forcePathStyle: bool(env.S3_FORCE_PATH_STYLE, true),
      }
      : undefined,
    uploads: env.S3_ENDPOINT && env.UPLOADS_S3_ACCESS_KEY
      ? { endpoint: env.S3_ENDPOINT, region: env.S3_REGION || 'garage', accessKey: env.UPLOADS_S3_ACCESS_KEY, secretKey: req(env, 'UPLOADS_S3_SECRET_KEY'), bucket: env.UPLOADS_S3_BUCKET || 'rental-uploads', forcePathStyle: bool(env.S3_FORCE_PATH_STYLE, true) }
      : undefined,
    clamav: env.CLAMAV_HOST ? { host: env.CLAMAV_HOST, port: num(env.CLAMAV_PORT, 3310) } : undefined,
    eventsQueue: env.AMQP_QUEUE ?? 'rental-service.events',
    links: links(env.PORTAL_LINKS),
    appsDomain: appsDomain(env.APPS_DOMAIN || 'apps.example.test'),
    displayTz: env.DISPLAY_TZ || 'UTC',
    weekTz: env.WEEK_TZ || 'Asia/Kolkata',
    templateUrl: /^https:\/\//.test(env.STATIC_TEMPLATE_URL ?? '') ? env.STATIC_TEMPLATE_URL : undefined,
    gamesUrl: /^https?:\/\//.test(env.GAMES_URL ?? '') ? env.GAMES_URL!.replace(/\/$/, '') : undefined,
    siteSleepMinutes: num(env.SITE_SLEEP_MINUTES, 0) || undefined,
    linuxSleepMinutes: num(env.LINUX_SLEEP_MINUTES, 0) || undefined,
    dataExport: bool(env.DATA_EXPORT_ENABLED, false),
    minecraftAddress: env.MINECRAFT_ADDRESS || undefined,
    createdBy: env.CREATED_BY || undefined,
    repoUrl: /^https:\/\//.test(env.REPO_URL ?? '') ? env.REPO_URL : undefined,
    amqp: { url: env.AMQP_URL || undefined, exchange: env.AMQP_EXCHANGE ?? 'crisper.events', dlx: env.AMQP_DLX ?? 'crisper.dlx', declare: bool(env.AMQP_DECLARE, false) },
    outboxRetentionDays: num(env.OUTBOX_RETENTION_DAYS, 7),
  };
  const bad = production ? productionProblems(config, env) : [];
  if (config.minecraftAddress && config.backends['game-lobbies'].mode === 'off') throw new Error('MINECRAFT_ADDRESS needs BACKEND_GAME_LOBBIES_MODE: game-lobbies keeps the game accounts');
  if (bad.length) throw new Error(`refusing to start outside development:\n  - ${bad.join('\n  - ')}`);
  return config;
}
