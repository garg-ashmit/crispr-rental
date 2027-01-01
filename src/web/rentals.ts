import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FEATURES, UPDATE_PHASES, type UpdateInfo } from '../backends/types.js';
import { HttpProblem } from '../problem.js';
import { EXPORT_DAYS, type RentalExport } from '../rentals/exports.js';
import { pausable } from '../rentals/lifecycle.js';
import type { QueueEntry } from '../rentals/places.js';
import { KEEP_COPY, type Kind, type Rental, bookable } from '../rentals/service.js';
import {
  KIND_LABEL, type PageDeps, type Viewer, back, body, bytes, checkCsrf, csrf, endpointsHtml, endpointsOf, helpers, notice, plural, reasonText, requireViewer, resources, send, shortName, siteOpensLater, siteUrl, span, status,
  planSize, tokensPerWeek, user,
} from './common.js';
import { esc } from './layout.js';

const PERIOD_STATE: Record<string, string> = {
  held: 'Reserved', free: 'Free', closing: 'Being charged', settled: 'Charged', released: 'Not charged', written_off: 'Not paid',
};
const running = (r: Rental) => r.state === 'active' || r.state === 'expiring';

export function registerRentals(app: FastifyInstance, d: PageDeps): void {
  const { when, day, shortDay, time, seconds, today, now, stubBanner } = helpers(d);
  const { rentals } = d;

  const post = (r: Rental, v: Viewer, action: string, inner: string, cls = '') => `<form method="post" action="/rentals/${esc(r.id)}/${action}"${cls ? ` class="${cls}"` : ''}>${csrf(v)}${inner}</form>`;
  const busy = (r: Rental) => r.state === 'requested' || r.state === 'provisioning' || siteOpensLater(r) || !!r.stop_requested_at || (r.delete_requested && r.state !== 'deleted');
  const until = (t: Date) => (today(t) ? `today, ${time(t)}` : day(t));
  const kindPlan = (r: Rental) => `${KIND_LABEL[r.kind]}, ${esc(r.plan_name)}`;
  const DIALOG_X = (id: string) => `<button class="x" type="button" popovertarget="${id}" popovertargetaction="hide" aria-label="Close">✕</button>`;

  const STEPS: Record<NonNullable<UpdateInfo['phase']>, string> = { downloading: 'Downloading code', building: 'Building', starting: 'Starting' };
  const step = (u: UpdateInfo): string => `${STEPS[u.phase!]}, step ${UPDATE_PHASES.indexOf(u.phase!) + 1} of 3`;
  /** Whether the row shows an update: of a service that runs, or of one that is built for the first time. */
  const updating = (r: Rental, u: UpdateInfo | null): u is UpdateInfo & { phase: NonNullable<UpdateInfo['phase']> } => !!u?.phase && !r.stop_requested_at && !r.delete_requested && (running(r) || r.state === 'provisioning');

  /** Two short lines: how it is doing. */
  const doing = (r: Rental, u: UpdateInfo | null): string => {
    const line = (tone: string, text: string, more = '') => `<span class="dotc ${tone}">${text}</span><span>${more}</span>`;
    if (r.stop_requested_at || r.delete_requested) return line('off', 'Stopping', esc(r.message ?? ''));
    if (updating(r, u)) return line('spin b', running(r) ? 'Updating' : 'Being deployed', step(u));
    if (r.state === 'requested' || r.state === 'provisioning') return line('y', r.backend === 'hosting' ? 'Being deployed' : 'Starting', esc(r.message ?? ''));
    if (r.paused_at) return line('off', r.pause_reason === 'hours' ? 'Hours used' : 'Paused', r.pause_reason === 'hours' ? 'Resets Monday · upgrade anytime' : 'Files are preserved');
    if (r.backend_state === 'failed') return line('r', 'Failed', esc(r.message ?? ''));
    if (r.backend_state === 'pending') return line('y', 'Starting', esc(r.message ?? ''));
    if (u?.failed) return line('r', 'Update failed', 'Previous version online');
    return line('g', 'Active', r.started_at ? `Since ${shortDay(r.started_at)}` : '');
  };

  /** Two short lines: the term and its price. */
  const term = (r: Rental, left?: number): string => {
    if (left !== undefined && running(r) && !rentals.renewable(r)) return `<span>${left ? span(left) : 'No hours'} left</span><span>${r.price_per_period ? 'total' : 'this week'}</span>`;
    const price = r.token_exempt || !r.price_per_period ? 'Free' : r.backend === 'linux-instances' && r.weekly_hours ? `${plural(r.price_per_period, 'token')} for ${r.weekly_hours} h` : r.period === 'week' ? tokensPerWeek(r.price_per_period) : `${plural(r.price_per_period, 'token')} per ${esc(r.period)}`;
    if (!running(r) || !r.active_until) return `<span>${r.period === 'week' ? 'Term: 1 week' : ''}</span><span>${price}</span>`;
    if (r.grace_until) return `<span><b>Not enough tokens</b></span><span>Stops ${until(r.grace_until)}</span>`;
    const ahead = r.periods_planned - r.periods_used;
    const end = new Date(r.active_until.getTime() + ahead * ({ hour: 3600_000, day: 86_400_000, week: 604_800_000 })[r.period]);
    return `<span>${ahead > 0 && r.period === 'week' ? 'Renewed until' : today(end) ? 'Ends' : r.token_exempt || !r.price_per_period ? 'Runs until' : 'Paid until'} ${until(end)}</span><span>${price}</span>`;
  };

  const pauseButton = (r: Rental, v: Viewer): string => {
    if (!pausable(r) || !running(r) || r.stop_requested_at || r.delete_requested) return '';
    if (r.paused_at && r.pause_reason === 'hours') return '<a class="btn sm pri" href="/linux">Upgrade plan</a>';
    return post(r, v, r.paused_at ? 'unpause' : 'pause', `<button class="btn sm${r.paused_at ? ' pri' : ''}" type="submit">${r.paused_at ? 'Resume' : 'Pause'}</button>`);
  };
  const queued = async (e: QueueEntry, v: Viewer): Promise<string> => {
    const form = (what: string, inner: string) => `<form method="post" action="/queue/${esc(e.id)}/${what}">${csrf(v)}${inner}</form>`;
    const name = e.rental_id ? `${esc(e.label)}` : esc(e.label);
    const service = `${KIND_LABEL[(e.input.kind as Kind | undefined) ?? (e.backend === 'linux-instances' ? 'linux' : 'website')]}${e.rental_id ? ', waiting to resume' : ''}`;
    const row = (tone: string, a: string, b: string, c: string, acts: string) => `<div class="item"><div class="rent"><div><b>${name}</b><span>${service}</span></div><div><span class="dotc ${tone}">${a}</span><span>${b}</span></div><div>${c}</div><div></div><div class="acts">${acts}</div></div></div>`;
    if (e.state === 'offered') {
      return e.backend === 'linux-instances' ? row('g', 'Your turn', `Start before ${time(e.expires_at!)}`, '<span>The place is reserved for you</span>', `${form('start', '<button class="btn sm pri" type="submit">Start now</button>')}${form('leave', '<button class="btn sm" type="submit">Leave</button>')}`)
        : row('y', 'Starting', 'It is your turn', '', '');
    }
    if (e.state !== 'waiting') return row('r', e.state === 'missed' ? 'Turn missed' : 'Not started', esc(e.message), '<span>You may order again</span>', form('leave', '<button class="btn sm" type="submit">Remove</button>'));
    const ahead = await rentals.places.ahead(e);
    const at = e.backend === 'linux-instances' ? await rentals.expectedAt(ahead) : undefined;
    return row('y', 'Queued', ahead ? `${ahead} ahead of you` : 'You are next', `<span>${at ? `Estimated time: ${today(at) ? time(at) : `${day(at)}, ${time(at)}`}` : 'No tokens are charged while you wait'}</span>`, form('leave', '<button class="btn sm" type="submit">Leave the queue</button>'));
  };

  const openButton = (r: Rental): string => (r.backend === 'hosting' && running(r) && !siteOpensLater(r) && !r.stop_requested_at
    ? `<a class="btn sm ext" href="${esc(siteUrl(r))}" target="_blank" rel="noopener noreferrer">Open</a>` : '');

  /** CPU and memory in percent of the plan. The script fills them in; paused or without a number they are grey. */
  const bars = (r: Rental): string => {
    const on = running(r) && !r.paused_at;
    return `<div class="vb"${on ? ` data-usage="${esc(r.id)}"` : ''} data-off>${['CPU', 'RAM'].map((n) => `<div role="meter" aria-label="${n}" aria-valuenow="0" aria-valuemin="0" aria-valuemax="100" tabindex="0" title="${on ? `${n}: not measured yet` : `${n}: paused`}"><span aria-hidden="true">${[...n].join('<br>')}</span><i></i></div>`).join('')}</div>`;
  };

  const downloadDialog = (r: Rental, v: Viewer, copies: RentalExport[], next?: Date): string => {
    const id = `dl-${r.id}`;
    const linux = r.kind === 'linux';
    const making = copies.some((x) => x.state === 'running');
    const ready = copies.filter((x) => rentals.exports.available(x));
    const failed = copies[0]?.state === 'failed' || copies[0]?.state === 'empty' ? copies[0] : undefined;
    return `<button class="btn sm" type="button" popovertarget="${id}">Download data</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><div><h2 id="${id}-t">Download data</h2><div class="by">${esc(shortName(r))}, ${KIND_LABEL[r.kind]}</div></div>
      <p>${linux ? 'The archive contains your home folder, the list of installed packages and the settings you changed.' : 'The archive contains the files stored by your application, a copy of its database and the address of the source code.'}</p>
      <p>${linux ? 'Folders that can be created again, such as caches and node_modules, are not included.' : 'The source code itself is in your repository. Values of environment variables are not included.'} The maximum size is 2 GB.</p>
      ${ready.map((x) => `<div class="fl"><span>${day(x.created_at)}, ${time(x.created_at)}<br><span class="by">${esc(bytes(Number(x.bytes ?? 0)))}, available until ${day(new Date(x.finished_at!.getTime() + EXPORT_DAYS * 86_400_000))}</span></span><a class="btn sm pri" href="/rentals/${esc(r.id)}/exports/${esc(x.id)}">Download</a></div>`).join('')}
      ${failed && !ready.length ? `<div class="note">${esc(failed.message)}</div>` : ''}
      ${making ? '<div class="state">Creating the archive. You may close this window; the archive appears here when it is ready.</div>' : next ? `<p class="fine">One archive a day is possible. The next one: ${day(next)}, ${time(next)}.</p>` : `<div class="acts">${post(r, v, 'export', '<button class="btn pri" type="submit">Create archive</button>')}</div>`}</div></div></dialog>`;
  };

  const deleteDialog = (r: Rental, v: Viewer): string => {
    const id = `del-${r.id}`;
    return `<button class="btn sm bad" type="button" popovertarget="${id}">Delete</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><h2 id="${id}-t">Delete ${esc(shortName(r))}?</h2>
      <p>The service stops now. ${rentals.exports.on ? 'A backup' : 'Its data'} is kept for ${plural(rentals.k.s.stoppedKeepDays, 'day')} and then deleted permanently.${r.period === 'week' && r.price_per_period && !r.token_exempt ? ' Tokens for the current week are not returned.' : ''}</p>
      <div class="acts">${post(r, v, 'stop', '<button class="btn bad" type="submit">Delete</button>')}<button class="btn" type="button" popovertarget="${id}" popovertargetaction="hide">Cancel</button></div></div></div></dialog>`;
  };

  const linuxLog = async (r: Rental): Promise<string> => {
    const words: Record<string, string> = {
      rent: 'order accepted', started: `system started, ${r.label}`, resume: 'started again', restart: 'restarted', ssh_key: 'SSH key changed', stop: 'stopped, files preserved', expire: 'term ended', admin_stop: 'stopped by an administrator', renewed: 'term renewed', pause: 'paused, files preserved', unpause: 'resumed', extend: 'renewed', export: 'archive requested',
    };
    const list = (await rentals.admin.auditLog(100, r.id)).filter((a) => words[a.action]).reverse();
    const idle = (a: (typeof list)[number]) => (a.action === 'pause' && a.detail.reason === 'idle' ? 'no activity, paused, files preserved' : a.action === 'pause' && a.detail.reason === 'hours' ? 'weekly hours used, paused, files preserved' : words[a.action]);
    const events = list.map((a) => `<em>${shortDay(a.created_at)} ${seconds(a.created_at)}</em> ${esc(idle(a))}`);
    const ssh = endpointsOf(r).find((e) => e.kind === 'ssh');
    const liveLine = `<em>Live status</em> ${esc(r.state)}${r.backend_state ? ` (${esc(r.backend_state)})` : ''}${r.message ? ` — ${esc(r.message)}` : ''}${ssh && ssh.kind === 'ssh' ? ` · ${esc(ssh.host)}:${esc(ssh.port)}` : ''}${r.backend_checked_at ? ` · checked ${shortDay(r.backend_checked_at)} ${seconds(r.backend_checked_at)}` : ''}`;
    return [...events, liveLine].join('\n');
  };
  const siteLog = async (r: Rental, v: Viewer): Promise<string> => {
    const say = (e: unknown) => (e instanceof HttpProblem ? e.detail ?? e.title : 'The platform did not answer.');
    const [build, log] = await Promise.all([
      rentals.builds(user(v), r.id).then(async (b) => (b[0] ? `${b[0].message ?? ''}\n${await rentals.buildLog(user(v), r.id, b[0].id)}` : '')).catch(() => ''),
      rentals.logs(user(v), r.id, 300).catch(say),
    ]);
    return `${build ? `<em>Build</em>\n${esc(build.slice(-60_000).trim())}\n\n` : ''}<em>Application</em>\n${esc(log.trim() || 'No output yet.')}`;
  };

  const ago = (t: string): string => {
    const m = Math.max(0, Math.round((now().getTime() - Date.parse(t)) / 60_000));
    return m < 1 ? 'just now' : m < 60 ? `${plural(m, 'minute')} ago` : m < 1440 ? `${plural(Math.round(m / 60), 'hour')} ago` : `on ${shortDay(new Date(t))}`;
  };
  /** The row about the repository: what runs, when it was last checked, and the switch. An older hosting says nothing about it; then only the button is there. */
  const updateRow = (r: Rental, v: Viewer, u: UpdateInfo | null): string => {
    const busyNow = updating(r, u);
    const button = post(r, v, 'rebuild', `<button class="btn sm" type="submit"${busyNow ? ' disabled' : ''}>${busyNow ? 'Updating' : 'Update now'}</button>`);
    if (r.spec.image) return `<div class="updr"><div class="ut"><b>Docker image</b><span>Update now downloads the image again</span></div>${button}</div>`;
    const why = (t: string) => esc(t.replace(/[.\s]+$/, '') || 'no reason was given');
    const branch = r.spec.git_ref ? `Branch ${esc(r.spec.git_ref)}` : 'Default branch';
    if (!u) return `<div class="updr"><div class="ut"><b>Updates</b><span>${branch}. Update now deploys the newest commit</span></div>${button}</div>`;
    const ran = u.running_commit ? `, running ${esc(u.running_commit.slice(0, 7))}${u.updated_at ? `, ${today(new Date(u.updated_at)) ? `today ${time(new Date(u.updated_at))}` : shortDay(new Date(u.updated_at))}` : ''}` : '';
    return `<div class="updr"><div class="ut"><b>Update after every merge<button type="button" class="inf-b nojs-hide" aria-label="About automatic updates" aria-expanded="false" aria-controls="about-${esc(r.id)}">i</button></b><span>${branch}${ran}${u.auto && u.checked_at ? `, checked ${ago(u.checked_at)}` : ''}</span></div>${button}
      ${post(r, v, 'auto-update', `<input type="hidden" name="on" value="${u.auto ? '0' : '1'}"><button type="submit" class="sw${u.auto ? ' on' : ''}" role="switch" aria-checked="${u.auto}" aria-label="Update after every merge"><i></i></button>`)}
      <p class="about" id="about-${esc(r.id)}">New commits are found within about 5 minutes and deployed automatically. The current version stays online until the new one has started.</p>
      ${u.failed && !busyNow ? `<p class="bad">${u.failed.commit ? `Update to commit ${esc(u.failed.commit.slice(0, 7))} failed: ${why(u.failed.reason)}. See Logs.${u.auto ? ' The next commit is tried automatically.' : ''}` : `No updates at the moment: ${why(u.failed.reason)}.`}</p>` : ''}</div>`;
  };
  const keyDialog = (r: Rental, v: Viewer): string => {
    const id = `key-${r.id}`;
    if (r.paused_at) return '<button class="btn sm" type="button" disabled title="Resume the instance first">Change SSH key</button>';
    return `<button class="btn sm" type="button" popovertarget="${id}">Change SSH key</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><h2 id="${id}-t">Change SSH key</h2><p>The new key replaces the one from your order. Keys that you added yourself on the system stay.</p>
      ${post(r, v, 'ssh-key', `<label class="field">New SSH public key<textarea name="ssh_public_key" rows="3" required placeholder="ssh-ed25519 AAAA..." autocomplete="off" spellcheck="false"></textarea><small>Paste the content of the file ending in .pub. <a class="link" href="/docs#ssh">Create an SSH key</a></small></label><div class="acts"><button class="btn pri" type="submit">Change key</button><button class="btn" type="button" popovertarget="${id}" popovertargetaction="hide">Cancel</button></div>`, 'stack')}</div></div></dialog>`;
  };

  /** What is behind "Manage". Loaded only for the one rental that is opened. */
  const COPY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const planDialog = (r: Rental, v: Viewer, linuxPlans: Awaited<ReturnType<typeof rentals.plans>>, label = 'Change plan'): string => {
    const isLiveNow = running(r);
    const options = linuxPlans.filter((p) => p.period === 'week' && p.display_tokens_per_period > 0 && (!isLiveNow || p.display_tokens_per_period > r.price_per_period));
    if (!options.length) return '';
    const id = `pl-${r.id}`;
    return `<button class="btn sm${isLiveNow ? '' : ' pri'}" type="button" popovertarget="${id}">${esc(label)}</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><h2 id="${id}-t">${esc(label)} · ${esc(shortName(r))}</h2>
      <p>${isLiveNow ? 'Pay the token difference to upgrade resources immediately while keeping all files.' : 'Start a fresh paid session with your existing files preserved. Paid sessions include 20 hours total (re-buyable after ending).'}</p>
      ${post(r, v, 'change-plan', `<input type="hidden" name="request_id" value="${randomUUID()}"><div class="stack">${options.map((p, i) => {
        const diff = isLiveNow ? Math.max(0, p.display_tokens_per_period - r.price_per_period) : p.display_tokens_per_period;
        return `<label class="fl" style="cursor:pointer;gap:10px;align-items:center"><input type="radio" name="plan" value="${esc(p.slug)}"${i === 0 ? ' checked' : ''}><span><b>${esc(p.name)}</b><br><span class="by">${esc(planSize(p))}, ${p.resources.storage_gib} GB${p.weekly_hours ? `, ${p.weekly_hours} h total` : ''}</span></span><b>${diff} tokens${isLiveNow ? ' diff' : ''}</b></label>`;
      }).join('')}</div><div class="acts"><button class="btn pri" type="submit">${isLiveNow ? 'Upgrade now' : 'Start session'}</button><button class="btn" type="button" popovertarget="${id}" popovertargetaction="hide">Cancel</button></div>`, 'stack')}</div></div></dialog>`;
  };
  const manage = async (r: Rental, v: Viewer, u: UpdateInfo | null): Promise<string> => {
    const f = FEATURES[r.backend]!;
    const up = running(r) || r.state === 'provisioning';
    const quiet = !r.stop_requested_at && !r.delete_requested;
    const [copies, next, log, allPlans] = await Promise.all([rentals.exports.list(r.id), rentals.exports.nextAt(r.id, r.owner_sub), r.backend === 'hosting' ? siteLog(r, v) : linuxLog(r), r.kind === 'linux' ? rentals.plans() : Promise.resolve([])]);
    const ssh = r.paused_at ? undefined : endpointsOf(r).find((e) => e.kind === 'ssh');
    const more = bookable(r);
    const buttons = !quiet ? '' : [
      rentals.renewable(r) ? post(r, v, 'renew', `<input type="hidden" name="request_id" value="${randomUUID()}"><button class="btn sm pri" type="submit">Renew for one week</button>`) : '',
      r.period !== 'week' && running(r) && more > 0 ? post(r, v, 'extend', `<input type="hidden" name="request_id" value="${randomUUID()}"><input type="hidden" name="periods" value="1"><button class="btn sm" type="submit">Extend by one ${esc(r.period)}</button>`) : '',
      r.kind === 'linux' && running(r) ? planDialog(r, v, allPlans.filter((p) => p.backend === 'linux-instances'), 'Upgrade plan') : '',
      r.kind === 'linux' && running(r) ? keyDialog(r, v) : '',
      f.restart && up && !r.paused_at ? post(r, v, 'restart', '<button class="btn sm" type="submit">Restart</button>') : '',
      rentals.exports.on && r.started_at && r.kind !== 'room' ? downloadDialog(r, v, copies, next) : '',
      deleteDialog(r, v),
    ].join('');
    const url = siteUrl(r);
    return `<div class="fold"><div class="more">
      ${r.message && r.backend_state === 'failed' ? `<div class="err">${esc(r.message)}</div>` : ''}
      <div class="acts">${buttons}</div>
      ${ssh?.kind === 'ssh' ? `<div class="stack"><div class="cmdbox"><code class="cmd" tabindex="0">${esc(ssh.command)}</code><button class="cmd-copy nojs-hide" type="button" data-copy="${esc(ssh.command)}" data-said="SSH command copied" aria-label="Copy SSH command" title="Copy SSH command">${COPY_ICON}</button></div><p class="fine">Run this command in a terminal on your computer. If your key is in another file, change its name in the command.</p></div>` : ''}
      <dl class="meta">${r.backend === 'hosting' ? `<div><dt>Address</dt><dd>${siteOpensLater(r) || !running(r) ? `${esc(url)}<br><span class="by">opens when it is ready</span>` : `<a class="link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`}</dd></div><div><dt>Source</dt><dd>${esc(r.spec.image ?? r.spec.git_url)}</dd></div>` : `<div><dt>System</dt><dd>${esc(r.label)}</dd></div>`}
        <div><dt>Plan</dt><dd>${esc(planSize(r))}, ${esc(r.resources.storage_gib)} GB storage</dd></div><div><dt>Term</dt><dd>${r.active_until ? `until ${until(r.active_until)}` : 'begins when the service is ready'}</dd></div></dl>
      ${f.env && r.started_at ? `<details class="dd"><summary>Environment variables (${r.env_names.length})</summary><div>${post(r, v, 'env', `${r.env_names.length ? `<p class="fine">Select a variable to remove it. Values are not displayed.</p><div class="checks">${r.env_names.map((n) => `<label><input type="checkbox" name="unset" value="${esc(n)}"><code>${esc(n)}</code></label>`).join('')}</div>` : ''}
        <label class="field">Add or change<textarea name="env" rows="3" placeholder="NAME=value" autocomplete="off" spellcheck="false"></textarea><small>One per line. The application restarts with the new values.</small></label><div class="acts"><button class="btn sm" type="submit">Save and restart</button></div>`, 'stack')}</div></details>` : ''}
      ${f.source && up && r.spec.git_url ? `<details class="dd"><summary>Source</summary><div>${post(r, v, 'source', `<label class="field">Repository address<input name="git_url" type="url" required maxlength="500" value="${esc(r.spec.git_url)}"></label><div class="pair"><label class="field">Application folder<input name="root_dir" maxlength="200" value="${esc(r.spec.root_dir)}"></label><label class="field">Branch, tag or commit<input name="git_ref" maxlength="200" value="${esc(r.spec.git_ref)}"></label></div><div class="acts"><button class="btn sm" type="submit">Build and deploy</button></div>`, 'stack')}</div></details>` : ''}
      ${f.source && up && r.spec.image ? `<details class="dd"><summary>Source</summary><div>${post(r, v, 'source', `<input type="hidden" name="src" value="image"><div class="pair"><label class="field">Image address<input name="docker_image" required maxlength="250" value="${esc(r.spec.image)}"></label><label class="field">Application port<input name="port" inputmode="numeric" maxlength="5" value="${esc(r.spec.port)}"></label></div><div class="acts"><button class="btn sm" type="submit">Deploy this image</button></div>`, 'stack')}</div></details>` : ''}
      ${f.source && up && quiet ? updateRow(r, v, u) : ''}
      <details class="log" open><summary>Logs</summary><div class="term" tabindex="0" role="log" aria-label="Logs">${log || 'Nothing yet.'}</div></details></div></div>`;
  };

  const restartDialog = (r: Rental, v: Viewer, note: string): string => {
    const id = `re-${r.id}`;
    return `<button class="btn sm" type="button" popovertarget="${id}">Restart</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><h2 id="${id}-t">Restart ${esc(shortName(r))}?</h2>
      <p>A new week begins on the plan ${esc(r.plan_name)}, and the files are taken from the backup.${r.kind === 'linux' ? ' Installed programs are not included; their list is in your home folder.' : esc(note)}</p>
      <div class="acts">${post(r, v, 'restore', `<input type="hidden" name="request_id" value="${randomUUID()}"><button class="btn pri" type="submit">Restart</button>`)}<button class="btn" type="button" popovertarget="${id}" popovertargetaction="hide">Cancel</button></div></div></div></dialog>`;
  };

  const ended = async (r: Rental, v: Viewer): Promise<string> => {
    const over = r.stopped_at ?? r.deleted_at ?? r.updated_at;
    const failed = r.state === 'failed';
    const wait = r.delete_requested;
    const copy = r.state === 'deleted';
    const copies = rentals.exports.on && r.started_at ? await rentals.exports.list(r.id) : [];
    const making = copies.some((x) => x.state === 'running');
    const ready = copies.find((x) => rentals.exports.available(x));
    const note = r.env_names.length ? ` Enter its environment variables again afterwards: ${r.env_names.join(', ')}.` : '';
    const linuxPlans = r.kind === 'linux' && r.state === 'stopped' && !r.admin_locked && !wait ? (await rentals.plans()).filter((p) => p.backend === 'linux-instances') : [];
    const again = r.admin_locked || wait || making ? ''
      : copy ? (rentals.restorable(r) ? restartDialog(r, v, note) : '')
      : r.kind === 'linux' && r.stop_reason === 'hours_used' ? planDialog(r, v, linuxPlans, 'Start new session')
      : `${r.kind === 'linux' && r.state === 'stopped' ? planDialog(r, v, linuxPlans, 'Change plan') : ''}${post(r, v, 'resume', `<button class="btn sm" type="submit">${failed && !r.started_at ? 'Try again' : 'Restart'}</button>`)}`;
    const get = ready ? `<a class="btn sm" href="/rentals/${esc(r.id)}/exports/${esc(ready.id)}">Download</a>` : '';
    const id = `gone-${r.id}`;
    return `<div class="item" id="r-${esc(r.id)}"><div class="rent"><div><b>${esc(shortName(r))}</b><span>${kindPlan(r)}</span></div><div><span class="dotc ${failed ? 'r' : 'off'}">${failed ? 'Failed' : 'Ended'}</span><span>${failed ? esc(r.message ?? '') : `${day(over)}${r.stop_reason && r.stop_reason !== 'stopped_by_member' && r.stop_reason !== 'time_used_up' ? `. ${esc(reasonText(r.stop_reason))}` : ''}`}</span></div>
      <div><span>${r.admin_locked ? 'Stopped by an administrator' : wait ? 'Being deleted' : making ? 'Creating the backup' : copy ? (ready ? 'Backup available' : 'No stored data') : r.started_at ? 'Files are preserved' : ''}</span><span>${(r.kept_until ?? r.delete_after) && !wait ? `Deleted on ${day(r.kept_until ?? r.delete_after)}` : ''}</span></div>
      <div class="acts" style="grid-column:4/6">${again}${get}${r.admin_locked || wait ? '' : `<button class="btn sm bad" type="button" popovertarget="${id}">Delete</button><dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg">${DIALOG_X(id)}<div class="bd"><h2 id="${id}-t">Delete permanently?</h2><p>${copy ? `The backup of ${esc(shortName(r))} is deleted now.` : `All files of ${esc(shortName(r))} are deleted now.`} This cannot be undone.${rentals.exports.on ? '' : ` ${KEEP_COPY}`}</p><div class="acts">${post(r, v, 'delete', '<input type="hidden" name="sure" value="yes"><button class="btn bad" type="submit">Delete permanently</button>')}<button class="btn" type="button" popovertarget="${id}" popovertargetaction="hide">Cancel</button></div></div></div></dialog>`}</div></div></div>`;
  };

  app.get<{ Querystring: { open?: string } }>('/rentals', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect(`/login?return_to=${encodeURIComponent('/rentals')}`, 303);
    const [all, history, queue] = await Promise.all([rentals.mine(v.sub), rentals.history(v.sub), rentals.places.entry(v.sub)]);
    const waiting = await Promise.all(queue.map((e) => queued(e, v)));
    const live = all.filter((r) => rentals.isLive(r)).reverse();
    const past = await Promise.all(all.filter((r) => !rentals.isLive(r)).map((r) => ended(r, v)));
    const gone = history.filter((r) => r.state === 'deleted' && !all.some((x) => x.id === r.id));
    const open = live.find((r) => r.id === req.query.open);
    const rows = await Promise.all(live.map(async (r) => {
      const o = r === open;
      const u = await rentals.updateNow(r);
      const moving = updating(r, u);
      return `<div class="item" id="r-${esc(r.id)}"${busy(r) ? ` data-busy="1" data-state="${esc(r.state)}" data-bstate="${esc(r.backend_state ?? '')}" data-paused="${r.paused_at ? '1' : '0'}"` : ''}${moving && running(r) ? ` data-update="${esc(r.id)}" data-was="${u.phase}"` : ''}>${moving ? `<div class="load" role="progressbar" aria-label="Update of ${esc(shortName(r))}" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${UPDATE_PHASES.indexOf(u.phase) + 1}"><i></i></div>` : ''}<div class="rent"><div><b>${esc(shortName(r))}</b><span>${kindPlan(r)}</span></div><div>${doing(r, u)}</div><div>${term(r, await rentals.hours.left(rentals.k.pool, r))}</div>${bars(r)}
        <div class="acts">${openButton(r)}${pauseButton(r, v)}<a class="btn sm${rentals.renewable(r) ? ' pri' : ''}" data-fold="${o ? 'close' : 'open'}" href="/rentals${o ? '' : `?open=${esc(r.id)}`}#r-${esc(r.id)}" aria-expanded="${o}">${o ? 'Close' : rentals.renewable(r) ? 'Renew' : 'Manage'}</a></div></div>${o ? await manage(r, v, u) : ''}</div>`;
    }));
    const keep = plural(rentals.k.s.stoppedKeepDays, 'day');
    return send(reply, {
      // A page that reloads would throw away what is being typed, so with another rental open it stands still.
      title: 'My Rentals', viewer: v, active: 'mine', still: rows.some((x) => x.includes(' data-update="')), refresh: (all.some(busy) || queue.some((e) => e.state === 'offered' && e.backend === 'hosting')) && (!open || busy(open)) ? 5 : !open && queue.some((e) => e.state === 'waiting') ? 30 : undefined, body: `
      <div class="head"><div><h1 class="t">My Rentals</h1><p class="lead">Your active services, recent services and their usage.</p></div><div class="state">${live.length} of ${(await rentals.limits()).maxActivePerUser} in use</div></div>
      ${notice(req)}${stubBanner()}
      <section class="blk"><h2 class="s">Active</h2><div class="list">${rows.join('') + waiting.join('') || '<div class="empty"><p>You have no active rentals.</p></div>'}</div></section>
      <section class="blk"><h2 class="s">Ended in the last ${keep}</h2><p class="subl">${rentals.exports.on ? 'Backups are' : 'Data is'} kept for ${keep} after the term. Restart a service to continue where you stopped, or delete it now.</p><div class="list">${past.join('') || `<div class="empty"><p>Nothing here. Ended services appear for ${keep}.</p></div>`}</div></section>
      <details class="dd"><summary>Show history</summary><div>${gone.length ? `<table class="hist"><tr><th>Name</th><th>Service</th><th class="h">Period</th><th>Spent</th></tr>${gone.map((r) => `<tr><td><b>${esc(r.backend === 'hosting' ? r.label.split('.')[0] : r.label)}</b></td><td>${kindPlan(r)}</td><td class="h">${shortDay(r.started_at)} to ${shortDay(r.stopped_at ?? r.deleted_at)}</td><td>${r.spent ? plural(Math.round(r.spent), 'token') : 'Free'}</td></tr>`).join('')}</table>` : '<p style="margin:0">No earlier services.</p>'}</div></details>`,
    });
  });

  // One rental by itself: for admins, with everything that happened to it. Members get it on their own page.
  app.get<{ Params: { id: string } }>('/rentals/:id', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect(`/login?return_to=${encodeURIComponent(`/rentals/${req.params.id}`)}`, 303);
    const r = await rentals.get(req.params.id);
    const staff = v.roles.includes('admin') && (v.mfa || !d.adminRequireMfa);
    if (r?.owner_sub === v.sub && !staff) return reply.redirect(`/rentals?open=${r.id}#r-${r.id}`, 303);
    if (!r || (r.owner_sub !== v.sub && !staff)) throw new HttpProblem(404, 'unknown_rental', 'No such rental');
    const [periods, usage, exports, log] = await Promise.all([rentals.periods(r.id), rentals.usage(r.id), rentals.exports.list(r.id), rentals.admin.auditLog(100, r.id)]);
    return send(reply, {
      title: shortName(r), viewer: v, active: 'admin', body: `<div class="adm"><div style="display:flex;flex-direction:column;gap:8px">${back('/admin', 'Admin')}<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center"><h1>${esc(shortName(r))}</h1>${status(r.state)}</div><p class="lead">${kindPlan(r)}</p></div>
        <div class="card"><dl><dt>Status</dt><dd>${esc(r.message ?? '')}</dd>${endpointsOf(r).length ? `<dt>Access</dt><dd>${endpointsHtml(r)}</dd>` : ''}<dt>Member</dt><dd>${esc(r.owner_email ?? r.owner_sub)}</dd><dt>Resources</dt><dd>${esc(resources(r.resources))}</dd>
          <dt>Price</dt><dd>${r.token_exempt ? 'Free' : `${plural(r.price_per_period, 'token')} per ${esc(r.period)}`}</dd><dt>Used so far</dt><dd>${plural(r.periods_used, r.period)} of ${r.periods_planned} booked${usage ? `; measured ${esc(span(usage.seconds))} running, ${esc(span(usage.cpuSeconds))} of CPU time, ${esc(bytes(usage.egressBytes))} sent` : ''}</dd>
          ${r.stop_reason ? `<dt>Why it stopped</dt><dd>${esc(reasonText(r.stop_reason))}</dd>` : ''}<dt>Rented</dt><dd>${when(r.created_at)}</dd><dt>Rental id</dt><dd><code>${esc(r.id)}</code></dd></dl></div>
        ${exports.length ? `<section class="card"><h2>Copies</h2>${exports.map((x) => `<div class="small">${when(x.created_at)}: ${esc(x.state)} ${esc(x.message)}</div>`).join('')}<div class="small muted">Kept for ${EXPORT_DAYS} days. Only the member can download them.</div></section>` : ''}
        ${periods.length ? `<section style="display:flex;flex-direction:column;gap:12px"><h2>Token activity</h2><div class="table"><table><thead><tr><th>Period</th><th>From</th><th>To</th><th>Units</th><th>Result</th></tr></thead><tbody>${periods.map((p) => `<tr><td>${p.n}</td><td>${when(p.started_at)}</td><td>${when(p.ends_at)}</td><td>${p.quantity === null ? `up to ${p.units}` : `${p.quantity} of ${p.units}`}</td><td>${esc(PERIOD_STATE[p.state])}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
        <section style="display:flex;flex-direction:column;gap:12px"><h2>Audit log of this rental</h2><div class="table"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead><tbody>${log.map((a) => `<tr><td class="small">${when(a.created_at)}</td><td class="small">${esc(a.actor_sub)}</td><td>${esc(a.action)}</td><td class="small muted">${esc(JSON.stringify(a.detail))}</td></tr>`).join('')}</tbody></table></div></section></div>`,
    });
  });

  // ------------------------------------------------------------------------------------------------------------------ actions
  type P = { Params: { id: string } };
  const act = (name: string, note: string, fn: (v: Viewer, id: string, b: Record<string, unknown>) => Promise<unknown>) =>
    app.post<P>(`/rentals/:id/${name}`, async (req, reply) => {
      const v = checkCsrf(req);
      await fn(v, req.params.id, body(req));
      const id = encodeURIComponent(req.params.id);
      return reply.redirect(['stopped', 'deleted', 'paused'].includes(note) ? `/rentals?notice=${note}` : `/rentals?open=${id}&notice=${note}#r-${id}`, 303);
    });
  act('stop', 'stopped', (v, id) => d.rentals.stop(user(v), id));
  act('resume', 'resumed', (v, id, b) => d.rentals.resume(user(v), id, b.periods));
  app.post<P>('/rentals/:id/restore', async (req, reply) => {
    const v = checkCsrf(req);
    const id = await rentals.restartFromCopy(user(v), req.params.id, String(body(req).request_id ?? ''));
    return reply.redirect(`/rentals?open=${id}&notice=restored#r-${id}`, 303);
  });
  act('renew', 'renewed', (v, id, b) => rentals.renew(user(v), id, String(b.request_id ?? '')));
  act('pause', 'paused', (v, id) => rentals.pause(user(v), id));
  app.post<P>('/rentals/:id/unpause', async (req, reply) => {
    const v = checkCsrf(req);
    const how = await rentals.unpause(user(v), req.params.id);
    return reply.redirect(`/rentals?notice=${how === 'queued' ? 'queued' : 'unpaused'}`, 303);
  });
  app.post<P>('/queue/:id/start', async (req, reply) => {
    const v = checkCsrf(req);
    const id = await rentals.startTurn(user(v), req.params.id);
    return reply.redirect(`/rentals?open=${id}&notice=rented#r-${id}`, 303);
  });
  app.post<P>('/queue/:id/leave', async (req, reply) => {
    const v = checkCsrf(req);
    await rentals.places.leave(v.sub, req.params.id);
    return reply.redirect('/rentals?notice=left', 303);
  });
  act('extend', 'extended', (v, id, b) => d.rentals.extend(user(v), id, b.periods, String(b.request_id ?? '')));
  act('restart', 'restarted', (v, id) => d.rentals.restart(user(v), id));
  act('rebuild', 'rebuild', (v, id) => d.rentals.rebuild(user(v), id));
  act('source', 'source', (v, id, b) => d.rentals.changeSource(user(v), id, b));
  app.post<P>('/rentals/:id/auto-update', async (req, reply) => {
    const v = checkCsrf(req);
    const on = body(req).on === '1';
    await rentals.autoUpdate(user(v), req.params.id, on);
    const id = encodeURIComponent(req.params.id);
    return reply.redirect(`/rentals?open=${id}&notice=${on ? 'auto_on' : 'auto_off'}#r-${id}`, 303);
  });
  act('ssh-key', 'ssh_key', (v, id, b) => rentals.changeSshKey(user(v), id, b.ssh_public_key));
  act('change-plan', 'plan_changed', (v, id, b) => rentals.changePlan(user(v), id, String(b.plan ?? ''), String(b.request_id ?? '')));
  act('export', 'export', (v, id) => d.rentals.startExport(user(v), id));
  act('env', 'env', (v, id, b) => d.rentals.patchEnv(user(v), id, b.env, ([] as unknown[]).concat(b.unset ?? []).map(String)));
  act('delete', 'deleted', (v, id, b) => {
    if (b.sure !== 'yes') throw new HttpProblem(400, 'invalid_request', 'Please confirm', 'Tick the box to delete everything.');
    return d.rentals.remove(user(v), id);
  });

  app.get<{ Params: { id: string; export: string } }>('/rentals/:id/exports/:export', async (req, reply) => {
    const v = requireViewer(req);
    return reply.header('Cache-Control', 'no-store').redirect(await d.rentals.exports.link(v.sub, req.params.id, req.params.export), 303);
  });

  // The logs by themselves: longer, and plain text for saving.
  app.get<P>('/rentals/:id/logs', async (req, reply: FastifyReply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send(await rentals.logs(user(requireViewer(req)), req.params.id, 2000)));
  app.get<P & { Params: { build: string } }>('/rentals/:id/builds/:build', async (req, reply: FastifyReply) => reply.type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send(await rentals.buildLog(user(requireViewer(req)), req.params.id, req.params.build)));

  // ------------------------------------------------------------------------------------------------------------------ JSON API
  const view = (r: Rental) => ({
    id: r.id, plan: r.plan_slug, kind: r.kind, backend: r.backend, state: r.state, backend_state: r.backend_state, label: r.label, message: r.message, endpoints: endpointsOf(r), paid_until: r.active_until, paused_at: r.paused_at,
    periods_used: r.periods_used, periods_planned: r.periods_planned, period: r.period, delete_after: r.delete_after, created_at: r.created_at,
  });
  app.get('/v1/plans', async () => ({ items: (await d.rentals.plans()).map(({ id: _id, active: _a, sort_order: _s, ...p }) => p) }));
  app.get('/v1/rentals', async (req) => ({ items: (await d.rentals.mine(requireViewer(req).sub)).map(view) }));
  app.get<P>('/v1/rentals/:id/usage', async (req, reply) => reply.header('Cache-Control', 'no-store').send(await rentals.usageNow(requireViewer(req), req.params.id)));
  app.get<P>('/v1/rentals/:id/update', async (req, reply) => {
    const r = await rentals.owned(requireViewer(req), req.params.id);
    const u = await rentals.updateNow(r);
    return reply.header('Cache-Control', 'no-store').send({ phase: u?.phase ?? null, running_commit: u?.running_commit ?? null, failed: !!u?.failed });
  });
  app.get<P>('/v1/rentals/:id', async (req) => view(await d.rentals.owned(requireViewer(req), req.params.id)));
}
