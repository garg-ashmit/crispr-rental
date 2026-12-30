import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Endpoint } from '../backends/types.js';
import type { BackendMode } from '../config.js';
import { HttpProblem } from '../problem.js';
import type { Plan, Rental, Rentals } from '../rentals/service.js';
import { sshCommand } from '../rentals/sshkey.js';
import { esc, page, type Viewer as BaseViewer } from './layout.js';

export type Viewer = BaseViewer & { mfa: boolean };

export interface PageDeps {
  rentals: Rentals;
  ledgerMode: 'stub' | 'http';
  backendModes: Record<string, BackendMode>;
  adminRequireMfa: boolean;
  displayTz: string;
  /** The static-site template repository, once it is published. */
  templateUrl?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    viewer?: Viewer;
  }
}

const NOTICES: Record<string, string> = {
  rented: 'Your rental was requested. We are getting it ready; this page updates by itself.',
  env_lost: 'Your rental was requested, but the platform did not answer in time to take your variables. Set them again below once it is running.',
  resumed: 'Starting again. This page updates by itself.',
  stopped: 'Stopped, or stopping. Your data is kept and nothing more is charged.',
  extended: 'Extended. Each period is charged when it begins.',
  deleted: 'It is being deleted.',
  restarted: 'Restarting. Your data is kept.',
  env: 'Variables changed. The app restarts with them.',
  rebuild: 'The newest commit is being built. The old version keeps running until it is ready, then there is a short pause.',
  source: 'The new version is being built. The old one keeps running until it is ready.',
  push_on: 'From now on every push to the branch is built and published.',
  push_off: 'Pushes are not built any more. Use Deploy again to publish.',
  export: 'The export was requested. It appears below when it is ready.',
  reported: 'Thank you. The club looks at every report. For something urgent, also tell a member of the club in person.',
  admin_done: 'Done, and written to the audit log.',
  admin_stopping: 'The stop was recorded. Rentals whose platform does not answer are stopped as soon as it does.',
};

const LABEL: Record<string, string> = {
  requested: 'Requested', provisioning: 'Getting ready', active: 'Active', expiring: 'Ending soon', stopped: 'Stopped', failed: 'Failed', deleted: 'Deleted',
};
export const BACKEND_LABEL: Record<string, string> = { hosting: 'Hosting', 'linux-instances': 'Linux instances', 'game-lobbies': 'Game rooms' };

const REASON: Record<string, string> = {
  stopped_by_member: 'You stopped it', deleted_by_member: 'You deleted it', time_used_up: 'The booked time ended', no_tokens: 'Your tokens ran out',
  platform_stopped: 'The platform stopped it', provision_timeout: 'It was not ready in time', backend_refused: 'The platform refused it', backend_failed: 'It could not start',
  platform_lost: 'The platform lost it', ledger_unavailable: 'Tokens could not be checked', account_inactive: 'Your account is not active',
};
export const reasonText = (s: string): string => REASON[s] ?? s;

export const status = (s: string) => `<span class="st st-${esc(s)}">${esc(LABEL[s] ?? s)}</span>`;
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
export const SLEEP_NOTE = 'A site that nobody visits for 30 minutes goes to sleep and wakes at the next visit. Background work, such as timers and bots, stops while it sleeps.';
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
  return h >= 48 ? `${Math.floor(h / 24)} days ${h % 24} h` : h ? `${h} h ${m} min` : `${m} min`;
};

export function requireViewer(req: FastifyRequest): Viewer {
  if (!req.viewer) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
  return req.viewer;
}

export function checkCsrf(req: FastifyRequest): Viewer {
  const v = requireViewer(req);
  if (body(req).csrf !== v.csrf) throw new HttpProblem(403, 'csrf', 'This form expired', 'Please reload the page and try again.');
  return v;
}

export const notice = (req: FastifyRequest): string => {
  const key = String((req.query as Record<string, unknown>).notice ?? '');
  return Object.hasOwn(NOTICES, key) ? `<div class="notice" role="status">${esc(NOTICES[key])}</div>` : '';
};

/** Rows of the first version hold a single object instead of the list. */
export const endpointsOf = (r: Rental): Endpoint[] => (Array.isArray(r.endpoints) ? r.endpoints : [])
  .map((e: Endpoint) => (e.kind === 'ssh' ? { ...e, command: sshCommand(e.command, r.spec.ssh_public_key) } : e));
/** A site nobody answers at yet: its first build, a start after a stop, or a restart. Hosting says "pending" for all of them. */
export const siteOpensLater = (r: Rental): boolean => r.backend === 'hosting' && !r.stop_requested_at && !r.delete_requested
  && (r.state === 'requested' || r.state === 'provisioning' || ((r.state === 'active' || r.state === 'expiring') && r.backend_state === 'pending'));
export const endpointsHtml = (r: Rental): string => (siteOpensLater(r)
  ? `${esc(endpointsOf(r).find((e) => e.kind === 'https')?.url ?? `https://${r.label}`)}<div class="small muted">opens when it is ready</div>`
  : endpointsOf(r).map((e) => (
  e.kind === 'https' ? `<a href="${esc(e.url)}" rel="noopener noreferrer">${esc(e.url)}</a>`
    : e.kind === 'ssh' ? `<code>${esc(e.command)}</code>` : `<code>${esc(e.host)}:${esc(e.port)}</code> (${esc(e.kind)})`)).join('<br>'));

export const resources = (r: Plan['resources']): string => {
  const db = Number(r.extra?.database_mib ?? 0);
  return `${r.cpu_millicores / 1000} CPU · ${r.memory_mib >= 1024 ? `${r.memory_mib / 1024} GiB` : `${r.memory_mib} MiB`} memory · ${r.storage_gib} GiB storage${db ? ` · ${db} MiB database` : ''}`;
};
export const price = (p: { period: string; display_tokens_per_period: number }) => `${plural(p.display_tokens_per_period, 'token')} / ${p.period}`;

export function helpers(d: PageDeps) {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: d.displayTz, dateStyle: 'medium', timeStyle: 'short' });
  const when = (t: Date | string | null | undefined) => (t ? esc(fmt.format(new Date(t))) : '');
  const left = (t: Date | null) => {
    const s = t ? Math.round((t.getTime() - Date.now()) / 1000) : 0;
    return s <= 0 ? 'ended' : `${span(s)} left`;
  };
  const stubBanner = () => {
    const stubs = Object.entries(d.backendModes).filter(([, m]) => m === 'stub').map(([b]) => BACKEND_LABEL[b] ?? b);
    const parts = [
      d.ledgerMode === 'stub' ? 'Tokens are simulated: nothing is really charged.' : '',
      stubs.length ? `Simulated platforms: ${esc(stubs.join(', '))}. Nothing is really deployed yet.` : '',
    ].filter(Boolean);
    return parts.length ? `<div class="notice info small">Prototype. ${parts.join(' ')}</div>` : '';
  };
  const tokensBox = async (v: Viewer | undefined, mine?: Rental[]) => {
    if (!v) return `<div class="side"><div class="small muted" style="font-weight:600">Your tokens</div><p class="muted" style="margin:0;font-size:14px;line-height:22px">Sign in with Crispr One to see your balance and rent.</p><a class="btn btn-primary" href="/login">Sign in</a></div>`;
    if (d.rentals.isExempt(user(v))) return `<div class="side"><div class="small muted" style="font-weight:600">Tokens</div><div style="font-size:20px;font-weight:700;color:#4A4A4A">Free for teachers</div><p class="muted small" style="margin:0">Teachers are outside the token system. Your rentals cost nothing.</p></div>`;
    const bal = await d.rentals.balance(user(v));
    const f = mine ? d.rentals.forecast(mine, bal) : undefined;
    return `<div class="side"><div class="small muted" style="font-weight:600">Your balance${d.ledgerMode === 'stub' ? ' (simulated)' : ''}</div><div class="big">${bal === undefined ? '–' : esc(bal)}</div>
      ${f?.booked ? `<p style="margin:0;font-size:14px;line-height:22px">The time you booked will still cost about <b>${plural(f.booked, 'token')}</b>.${f.hoursLeft === undefined ? '' : ` <b>That is more than you have:</b> your balance lasts about ${f.hoursLeft >= 48 ? plural(Math.floor(f.hoursLeft / 24), 'day') : plural(f.hoursLeft, 'hour')}.`}</p>` : ''}
      <div class="rule" aria-hidden="true"><i></i><b></b><i></i></div>
      <p class="muted small" style="margin:0">You pay one period at a time. Its tokens are reserved when it begins and charged when it ends, only for the part you used. If it cannot start, nothing is charged.</p></div>`;
  };
  return { when, left, stubBanner, tokensBox };
}

export function send(reply: FastifyReply, o: Parameters<typeof page>[0]): FastifyReply {
  return reply.type('text/html').header('Cache-Control', 'no-store').send(page(o));
}

export function errorPage(reply: FastifyReply, viewer: Viewer | undefined, p: HttpProblem): FastifyReply {
  const next = p.status === 401 ? '<a class="btn btn-primary" href="/login" style="align-self:flex-start">Sign in</a>'
    : `<a href="${viewer ? '/rentals' : '/'}">${viewer ? 'My rentals' : 'All plans'}</a>`;
  return send(reply.status(p.status), { title: p.title, viewer, body: `<div class="card" style="max-width:640px;gap:16px"><h1>${esc(p.title)}</h1>${p.detail ? `<p class="lead">${esc(p.detail)}</p>` : ''}${next}</div>` });
}
