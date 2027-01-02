import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Endpoint } from '../backends/types.js';
import type { BackendMode } from '../config.js';
import type { Minecraft } from '../minecraft.js';
import { HttpProblem } from '../problem.js';
import type { Kind, Plan, Rental, Rentals } from '../rentals/service.js';
import { sshCommand } from '../rentals/sshkey.js';
import { esc, page, type Viewer as BaseViewer } from './layout.js';

export type Viewer = BaseViewer & { mfa: boolean; authAt?: Date | null };

export interface PageDeps {
  rentals: Rentals;
  ledgerMode: 'stub' | 'http';
  backendModes: Record<string, BackendMode>;
  adminRequireMfa: boolean;
  displayTz: string;
  /** The static-site template repository, once it is published. */
  templateUrl?: string;
  /** After how long without visitors a website, or without use a machine, goes to sleep: the same values as on the platforms. Unset: the pages say nothing about it. */
  siteSleepMinutes?: number;
  linuxSleepMinutes?: number;
  /** "Download my data" of Crispr One asks this service. */
  dataExport?: boolean;
  minecraft?: { api: Minecraft; address: string };
  /** The game server with the two games of the club. */
  gamesUrl?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    viewer?: Viewer;
  }
}

const NOTICES: Record<string, string> = {
  rented: 'Your order was accepted. The service is being prepared, and this page updates by itself.',
  env_lost: 'Your rental was requested, but the platform did not answer in time to take your variables. Set them again below once it is running.',
  resumed: 'The service is starting. This page updates by itself.',
  stopped: 'Deleted. A backup is kept for 7 days under "Ended in the last 7 days".',
  listing_sent: 'Saved. The entry is visible as soon as its files are scanned.',
  listing_removed: 'The listing was removed. The service continues to run.',
  listing_failed: 'Your service was ordered, but the listing could not be saved. Open Edit under "Your listings" and try again.',
  decided: 'Done. The decision was recorded.',
  game_password: 'Password saved. You can join the server now.',
  paused: 'Paused. Files are preserved.',
  unpaused: 'The instance is starting.',
  queued: 'You joined the queue. No tokens are charged while you wait. This page shows when it is your turn.',
  left: 'Removed from the queue.',
  renewed: 'Renewed for one week. The new term begins when the current one ends.',
  extended: 'Extended. Each period is charged when it begins.',
  deleted: 'Deleted permanently.',
  restarted: 'Restarting. Your data is kept.',
  env: 'Variables changed. The app restarts with them.',
  rebuild: 'The update has started. The current version stays online until the new one has started.',
  source: 'The new version is being built. The running version stays online until it is ready.',
  auto_on: 'Automatic updates are on.',
  auto_off: 'Automatic updates are off. Use "Update now" to deploy new commits.',
  ssh_key: 'The SSH key was changed. The new key works within a few minutes.',
  export: 'The archive is being created. It appears under "Download data" when it is ready.',
  restored: 'The service is starting again from its backup. This page updates by itself.',
  plan_changed: 'Plan updated. Your data is kept.',
  reported: 'Thank you. The club looks at every report. For something urgent, also tell a member of the club in person.',
  admin_done: 'Done, and written to the audit log.',
  admin_stopping: 'The stop was recorded. Rentals whose platform does not answer are stopped as soon as it does.',
};

const LABEL: Record<string, string> = {
  requested: 'Requested', provisioning: 'Getting ready', active: 'Active', expiring: 'Ending soon', stopped: 'Stopped', failed: 'Failed', deleted: 'Deleted',
};
export const BACKEND_LABEL: Record<string, string> = { hosting: 'Hosting', 'linux-instances': 'Linux instances', 'game-lobbies': 'Game rooms' };

const REASON: Record<string, string> = {
  stopped_by_member: 'You stopped it', deleted_by_member: 'You deleted it', time_used_up: 'The booked time ended', hours_used: 'Hours used up', no_tokens: 'Your tokens ran out',
  platform_stopped: 'The platform stopped it', provision_timeout: 'It was not ready in time', backend_refused: 'The platform refused it', backend_failed: 'It could not start',
  platform_lost: 'The platform lost it', ledger_unavailable: 'Tokens could not be checked', account_inactive: 'Your account is not active',
};
export const reasonText = (s: string): string => (s.startsWith('restricted:') ? `Stopped automatically: ${s.slice('restricted:'.length)}` : REASON[s] ?? s);

export const status = (s: string) => `<span class="st st-${esc(s)}">${esc(LABEL[s] ?? s)}</span>`;
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
/** Shown to the member: "Hosting", "Game server". */
export const KIND_LABEL: Record<Kind, string> = { website: 'Hosting', game: 'Game server', linux: 'Linux', room: 'Game room' };
/** The name of a rental without the domain. */
export const shortName = (r: Rental): string => (r.backend === 'hosting' ? String(r.spec.app ?? r.label.split('.')[0]) : r.label);
export const user = (v: Viewer) => ({ sub: v.sub, email: v.email, roles: v.roles });
export const csrf = (v: Viewer) => `<input type="hidden" name="csrf" value="${esc(v.csrf)}">`;
export const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
export const back = (href: string, text: string) => `<a href="${esc(href)}" style="text-decoration:underline;text-underline-offset:4px;font-size:14px">← ${esc(text)}</a>`;

export const bytes = (n: number): string => {
  const units = ['bytes', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${units[i]}`;
};
export const span = (seconds: number): string => {
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60);
  return h >= 48 ? `${Math.floor(h / 24)} days ${h % 24} h` : h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
};

export function requireViewer(req: FastifyRequest): Viewer {
  if (!req.viewer) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
  return req.viewer;
}

/** `fields`: of a form with files, which is not in req.body. */
export function checkCsrf(req: FastifyRequest, fields: Record<string, unknown> = body(req)): Viewer {
  const v = requireViewer(req);
  if (fields.csrf !== v.csrf) throw new HttpProblem(403, 'csrf', 'This form expired', 'Please reload the page and try again.');
  return v;
}

export const notice = (req: FastifyRequest): string => {
  const key = String((req.query as Record<string, unknown>).notice ?? '');
  return Object.hasOwn(NOTICES, key) ? `<div class="ok" role="status">${esc(NOTICES[key])}</div>` : '';
};

/** Rows of the first version hold a single object instead of the list. */
export const endpointsOf = (r: Rental): Endpoint[] => (Array.isArray(r.endpoints) ? r.endpoints : [])
  .map((e: Endpoint) => (e.kind === 'ssh' ? { ...e, command: sshCommand(e.command, r.spec.ssh_public_key, `crispr-${r.id.slice(0, 8)}`) } : e));
/** A site nobody answers at yet: its first build, a start after a stop, or a restart. Hosting says "pending" for all of them. */
export const siteOpensLater = (r: Rental): boolean => r.backend === 'hosting' && !r.stop_requested_at && !r.delete_requested
  && (r.state === 'requested' || r.state === 'provisioning' || ((r.state === 'active' || r.state === 'expiring') && r.backend_state === 'pending'));
export const siteUrl = (r: Rental): string => endpointsOf(r).find((e) => e.kind === 'https')?.url ?? `https://${r.label}`;
/** For the admin pages. Members get buttons. */
export const endpointsHtml = (r: Rental): string => (siteOpensLater(r) ? `${esc(siteUrl(r))} (opens when it is ready)`
  : endpointsOf(r).map((e) => (e.kind === 'https' ? `<a href="${esc(e.url)}" rel="noopener noreferrer">${esc(e.url)}</a>`
    : e.kind === 'ssh' ? `<code>${esc(e.command)}</code>` : `<code>${esc(e.host)}:${esc(e.port)}</code> (${esc(e.kind)})`)).join('<br>'));

const FRACTION: Record<number, string> = { 250: '¼', 500: '½', 750: '¾' };
const size = (mib: number): string => (mib >= 1024 ? `${mib / 1024} GB` : `${mib} MB`);
export const planSize = (p: Pick<Plan, 'resources'>): string => `${FRACTION[p.resources.cpu_millicores] ?? p.resources.cpu_millicores / 1000} CPU, ${size(p.resources.memory_mib)} memory`;
export const planUse = (p: Plan): string => {
  const db = Number(p.resources.extra?.database_mib ?? 0);
  return `${p.weekly_hours ? `${p.weekly_hours} hours${p.display_tokens_per_period ? ', to be used within 7 days' : ' per week'}, ` : ''}${p.resources.storage_gib} GB storage${db ? (db <= 128 ? ', small database' : ', database') : ''}. ${p.description}`;
};
export const tokensPerWeek = (n: number): string => (n ? `${plural(n, 'token')} per week` : 'Free');

export const resources = (r: Plan['resources']): string => {
  const db = Number(r.extra?.database_mib ?? 0);
  return `${r.cpu_millicores / 1000} CPU · ${r.memory_mib >= 1024 ? `${r.memory_mib / 1024} GiB` : `${r.memory_mib} MiB`} memory · ${r.storage_gib} GiB storage${db ? ` · ${db} MiB database` : ''}`;
};
export const price = (p: { period: string; display_tokens_per_period: number }) => `${plural(p.display_tokens_per_period, 'token')} / ${p.period}`;

export function helpers(d: PageDeps) {
  const make = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: d.displayTz, ...o });
  const full = make({ dateStyle: 'medium', timeStyle: 'short' });
  const weekday = make({ weekday: 'short' });
  const dayOnly = make({ day: 'numeric', month: 'short' });
  const clock = make({ hour: '2-digit', minute: '2-digit' });
  const ymd = make({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const seconds = make({ hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const when = (t: Date | string | null | undefined) => (t ? esc(full.format(new Date(t))) : '');
  const now = () => d.rentals.k.now();
  return {
    when,
    /** "Wed, 6 Jan" */
    day: (t: Date | null | undefined) => (t ? esc(`${weekday.format(t)}, ${dayOnly.format(t)}`) : ''),
    shortDay: (t: Date | null | undefined) => (t ? esc(dayOnly.format(t)) : ''),
    time: (t: Date) => esc(clock.format(t)),
    seconds: (t: Date) => esc(seconds.format(t)),
    today: (t: Date) => ymd.format(t) === ymd.format(now()),
    now,
    stubBanner: () => {
      const stubs = Object.entries(d.backendModes).filter(([, m]) => m === 'stub').map(([b]) => BACKEND_LABEL[b] ?? b);
      const parts = [d.ledgerMode === 'stub' ? 'Tokens are simulated: nothing is really charged.' : '', stubs.length ? `Simulated platforms: ${esc(stubs.join(', '))}. Nothing is really deployed.` : ''].filter(Boolean);
      return parts.length ? `<div class="note">Development copy. ${parts.join(' ')}</div>` : '';
    },
  };
}

export function send(reply: FastifyReply, o: Parameters<typeof page>[0]): FastifyReply {
  return reply.type('text/html').header('Cache-Control', 'no-store').send(page(o));
}

export function errorPage(reply: FastifyReply, viewer: Viewer | undefined, p: HttpProblem): FastifyReply {
  const next = p.status === 401 ? '<a class="btn pri" href="/login">Sign in</a>' : `<a class="btn" href="/">${viewer ? 'My Rentals' : 'Start page'}</a>`;
  return send(reply.status(p.status), { title: p.title, viewer, body: `<div class="head"><div><h1 class="t">${esc(p.title)}</h1>${p.detail ? `<p class="lead">${esc(p.detail)}</p>` : ''}</div></div><div class="acts">${next}</div>` });
}
