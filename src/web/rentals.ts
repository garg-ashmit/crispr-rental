import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FEATURES } from '../backends/types.js';
import { HttpProblem } from '../problem.js';
import { EXPORT_DAYS } from '../rentals/exports.js';
import type { PushDeploy } from '../rentals/push.js';
import { KEEP_COPY, LIVE_STATES, type Rental, bookable } from '../rentals/service.js';
import { SLEEP_NOTE, type PageDeps, type Viewer, back, body, bytes, checkCsrf, csrf, endpointsHtml, endpointsOf, helpers, notice, plural, reasonText, requireViewer, resources, send, siteOpensLater, span, status, user } from './common.js';
import { esc } from './layout.js';

const PERIOD_STATE: Record<string, string> = {
  held: 'Reserved', free: 'Free', closing: 'Being charged', settled: 'Charged', released: 'Not charged', written_off: 'Not paid',
};
const running = (r: Rental) => r.state === 'active' || r.state === 'expiring';

export function registerRentals(app: FastifyInstance, d: PageDeps): void {
  const { when, left, stubBanner, tokensBox } = helpers(d);

  const post = (r: Rental, v: Viewer, action: string, inner: string, attrs = 'class="inline"') =>
    `<form method="post" action="/rentals/${esc(r.id)}/${action}" ${attrs}>${csrf(v)}${inner}</form>`;
  const periodSelect = (r: Rental, max: number, label: string, prefix = '') => {
    const n = [...new Set([...Array.from({ length: Math.min(max, 12) }, (_, i) => i + 1), 24, 30, 48, 72, 168, max])].filter((x) => x <= max).sort((a, b) => a - b);
    return `<select name="periods" aria-label="${label}">${n.map((x) => `<option value="${x}">${prefix}${plural(x, r.period)}</option>`).join('')}</select>`;
  };

  const actions = (r: Rental, v: Viewer): string => {
    if (r.delete_requested || r.state === 'deleted') return '';
    if (running(r) && !r.stop_requested_at) {
      const more = bookable(r);
      return `${more > 0 ? post(r, v, 'extend', `<input type="hidden" name="request_id" value="${randomUUID()}">${periodSelect(r, more, 'Extend by', '+')}<button class="btn btn-dark" type="submit">Extend</button>`) : ''}
        ${post(r, v, 'stop', '<button class="btn btn-danger" type="submit">Stop</button>')}`;
    }
    if (LIVE_STATES.includes(r.state)) return r.stop_requested_at ? '' : post(r, v, 'stop', '<button class="btn btn-danger" type="submit">Cancel</button>');
    if (r.admin_locked) return '<span class="small muted">Stopped by an administrator. Please contact the club.</span>';
    const max = bookable({ ...r, periods_planned: r.periods_used, run_first_period: r.periods_used });
    return post(r, v, 'resume', `${periodSelect(r, max, 'Run for')}<button class="btn btn-primary" type="submit">${r.state === 'failed' ? 'Try again' : 'Start again'}</button>`);
  };

  /** When it ends, or what happens to the data. */
  const time = (r: Rental): string => {
    if (running(r) && r.active_until) {
      const ahead = r.periods_planned - r.periods_used;
      const end = new Date(r.active_until.getTime() + ahead * (r.period === 'hour' ? 3600_000 : 86_400_000));
      if (r.grace_until) return `<b>Your tokens ran out.</b><div class="small muted">Stops ${when(r.grace_until)} unless your balance covers the next ${esc(r.period)}.</div>`;
      return `${esc(left(end))}<div class="small muted">booked until ${when(end)}</div>`;
    }
    if ((r.state === 'stopped' || r.state === 'failed') && r.delete_after) return `<span class="small">Data will be deleted ${when(r.delete_after)}</span>`;
    return `<span class="small muted">${when(r.deleted_at ?? r.created_at)}</span>`;
  };
  const busy = (r: Rental) => r.state === 'requested' || r.state === 'provisioning' || siteOpensLater(r) || !!r.stop_requested_at || (r.delete_requested && r.state !== 'deleted');

  app.get('/rentals', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect('/login?return_to=/rentals', 303);
    const list = await d.rentals.mine(v.sub);
    return send(reply, {
      title: 'My rentals', viewer: v, active: 'mine', refresh: list.some(busy) ? 4 : undefined, body: `
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px"><div style="display:flex;flex-direction:column;gap:8px"><h1>My rentals</h1>
        <p class="lead">Everything you rent. Stopping keeps your data for ${plural(d.rentals.k.s.stoppedKeepDays, 'day')}.</p></div><a class="btn btn-primary" href="/">Rent something</a></div>
      ${notice(req)}${stubBanner()}
      ${list.length === 0 ? '<div class="card"><p style="margin:0">You do not rent anything yet.</p><a href="/">See the plans →</a></div>'
        : `<div class="table"><table><thead><tr><th>Rental</th><th>Status</th><th>Time</th><th>Access</th><th>Actions</th></tr></thead><tbody>
        ${list.map((r) => `<tr><td><a href="/rentals/${esc(r.id)}" style="font-weight:700">${esc(r.plan_name)}</a><div class="small muted">${esc(r.label)}</div></td>
          <td>${status(r.state)}${r.message && (r.state !== 'active' || r.backend_state === 'failed') && r.state !== 'deleted' ? `<div class="small muted" style="margin-top:6px;max-width:220px">${esc(r.message)}</div>` : ''}</td>
          <td>${time(r)}</td><td style="max-width:280px">${endpointsHtml(r)}</td><td><div class="tools">${actions(r, v)}</div></td></tr>`).join('')}
        </tbody></table></div>`}
      <div class="row">${await tokensBox(v, list)}</div>`,
    });
  });

  const tools = (r: Rental, v: Viewer, push: PushDeploy | undefined): string => {
    const f = FEATURES[r.backend]!;
    if (r.state === 'deleted' || r.delete_requested) return '';
    const up = running(r) || r.state === 'provisioning';
    const parts = [
      f.logs || f.builds || (f.restart && up) ? `<div style="display:flex;flex-wrap:wrap;gap:12px">${f.logs ? `<a class="btn btn-ghost" href="/rentals/${esc(r.id)}/logs">Logs</a>` : ''}${f.builds ? `<a class="btn btn-ghost" href="/rentals/${esc(r.id)}/builds">Builds</a>` : ''}
        ${f.source && up ? post(r, v, 'rebuild', '<button class="btn btn-dark" type="submit">Deploy again</button>') : ''}
        ${f.restart && up ? post(r, v, 'restart', '<button class="btn btn-ghost" type="submit">Restart</button>') : ''}</div>` : '',
      f.source && d.rentals.push.offered(r) ? `<details${push?.enabled ? ' open' : ''}><summary>Deploy on every push: ${push?.enabled ? 'on' : 'off'}</summary><div class="tools">
        <span class="small muted">Every push to ${r.spec.git_ref ? `<code>${esc(r.spec.git_ref)}</code>` : 'the main branch'} is built and published. The repository must be public. <code>.crispr.yml</code> is not read, and nobody waits for your tests.</span>
        ${push?.enabled && push.message ? `<span class="small">Last push: ${esc(push.message)} ${when(push.updated_at)}</span>` : ''}
        ${post(r, v, push?.enabled ? 'push-off' : 'push-on', `<button class="btn btn-ghost" type="submit">${push?.enabled ? 'Switch off' : 'Switch on'}</button>`)}</div></details>` : '',
      f.source && up ? `<details><summary>Deploy another branch, commit or repository</summary>${post(r, v, 'source', `
        <label>Git repository<input name="git_url" type="url" required value="${esc(r.spec.git_url)}"></label>
        <label>Branch, tag or commit<input name="git_ref" value="${esc(r.spec.git_ref)}" placeholder="main"></label>
        <label>App folder<input name="root_dir" maxlength="200" value="${esc(r.spec.root_dir)}" placeholder="top folder"></label>
        <span class="small muted">To publish new commits of the same branch, use Deploy again.</span>
        <button class="btn btn-dark" type="submit" style="align-self:flex-start">Build and deploy</button>`, 'class="tools"')}</details>` : '',
      f.env && r.started_at ? `<details><summary>Environment variables (${r.env_names.length})</summary>${post(r, v, 'env', `
        ${r.env_names.length ? `<div class="small muted">Tick a variable to remove it. Values are never shown.</div>${r.env_names.map((n) => `<label class="check"><input type="checkbox" name="unset" value="${esc(n)}"><code>${esc(n)}</code></label>`).join('')}` : ''}
        <label>Add or change<textarea name="env" placeholder="NAME=value" autocomplete="off" spellcheck="false"></textarea></label>
        <button class="btn btn-dark" type="submit" style="align-self:flex-start">Save and restart</button>`, 'class="tools" autocomplete="off"')}</details>` : '',
      r.admin_locked ? '' : `<details class="danger"><summary>Delete it and all its data</summary>${post(r, v, 'delete', `
        <span class="small muted">This cannot be undone.${d.rentals.exports.on ? ' Export your data first if you need it.' : r.backend === 'game-lobbies' ? '' : ` ${KEEP_COPY}`}</span>
        <label class="check"><input type="checkbox" name="sure" value="yes" required>Delete everything in it now</label>
        <button class="btn btn-danger" type="submit" style="align-self:flex-start">Delete</button>`, 'class="tools"')}</details>`,
    ].filter(Boolean);
    return parts.length ? `<div class="card tools"><h2>Manage</h2>${parts.join('')}</div>` : '';
  };

  app.get<{ Params: { id: string } }>('/rentals/:id', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect(`/login?return_to=${encodeURIComponent(`/rentals/${req.params.id}`)}`, 303);
    const r = await d.rentals.get(req.params.id);
    const mine = r?.owner_sub === v.sub;
    // Admins may look (with their second factor), but only the member who rents it gets the tools.
    if (!r || (!mine && !(v.roles.includes('admin') && (v.mfa || !d.adminRequireMfa)))) throw new HttpProblem(404, 'unknown_rental', 'No such rental');
    const [periods, usage, exports, push] = await Promise.all([d.rentals.periods(r.id), d.rentals.usage(r.id), d.rentals.exports.list(r.id), d.rentals.push.get(r.id)]);
    const exporting = exports.some((x) => x.state === 'running');
    const wouldBe = d.ledgerMode === 'stub' ? ' (simulated)' : '';
    return send(reply, {
      title: r.plan_name, viewer: v, active: 'mine', refresh: busy(r) ? 3 : exporting ? 10 : undefined, body: `
      <div style="display:flex;flex-direction:column;gap:8px">${mine ? back('/rentals', 'My rentals') : back('/admin', 'Admin')}
        <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center"><h1>${esc(r.plan_name)}</h1>${status(r.state)}</div><p class="lead">${esc(r.label)}</p></div>
      ${notice(req)}
      <div class="row"><div style="flex:999 1 560px;min-width:0;display:flex;flex-direction:column;gap:24px">
        <div class="card"><dl>
          <dt>Status</dt><dd>${esc(r.message ?? '')}</dd>
          ${endpointsHtml(r) ? `<dt>Access</dt><dd>${endpointsHtml(r)}${r.backend === 'linux-instances' ? '<div class="small muted" style="margin-top:6px">The command offers only the key you name, so it also works for people with many keys. If yours is in another file, change its name in the command.</div>' : ''}</dd>` : ''}
          ${r.backend === 'hosting' && r.state !== 'deleted' ? `<dt>Sleep</dt><dd>${SLEEP_NOTE}</dd>` : ''}
          ${r.state === 'deleted' ? '' : `<dt>Time</dt><dd>${time(r)}</dd>`}
          <dt>Resources</dt><dd>${esc(resources(r.resources))}</dd>
          <dt>Price</dt><dd>${r.token_exempt ? 'Free (outside the token system)' : `${plural(r.price_per_period, 'token')} / ${esc(r.period)}`}</dd>
          <dt>Used so far</dt><dd>${plural(r.periods_used, r.period)} of ${r.periods_planned} booked${usage ? `; the platform measured ${esc(span(usage.seconds))} running, ${esc(span(usage.cpuSeconds))} of CPU time and ${esc(bytes(usage.egressBytes))} sent` : ''}</dd>
          ${r.stop_reason ? `<dt>Why it stopped</dt><dd>${esc(reasonText(r.stop_reason))}</dd>` : ''}
          <dt>Rented</dt><dd>${when(r.created_at)}</dd><dt>Rental id</dt><dd><code>${esc(r.id)}</code></dd>
        </dl>${mine ? `<div style="display:flex;flex-wrap:wrap;gap:12px">${actions(r, v)}</div>` : ''}</div>
        ${mine ? tools(r, v, push) : ''}
        ${mine && r.started_at && d.rentals.exports.on ? `<section class="card tools"><h2>Export your data</h2>
          <p class="muted small" style="margin:0">One archive with everything stored in this rental. It can be downloaded for ${EXPORT_DAYS} days.</p>
          ${exports.map((x) => `<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;font-size:14px"><span>${when(x.created_at)}</span>
            ${d.rentals.exports.available(x) ? `<a class="btn btn-ghost" href="/rentals/${esc(r.id)}/exports/${esc(x.id)}">Download (${esc(bytes(Number(x.bytes ?? 0)))})</a>` : `<span class="muted">${x.state === 'ready' ? 'Expired' : x.state === 'running' ? 'Being prepared' : esc(x.message)}</span>`}</div>`).join('')}
          ${r.state === 'deleted' || r.delete_requested || exporting ? '' : post(r, v, 'export', '<button class="btn btn-ghost" type="submit">Request an export</button>')}</section>` : ''}
        ${periods.length ? `<section style="display:flex;flex-direction:column;gap:12px"><h2>Token activity${wouldBe}</h2><div class="table"><table><thead><tr><th>Period</th><th>From</th><th>To</th><th>Used</th><th>Units</th><th>Result</th></tr></thead><tbody>
          ${periods.map((p) => `<tr><td>${p.n}</td><td>${when(p.started_at)}</td><td>${when(p.ends_at)}</td><td>${p.seconds_billed === null ? '' : esc(span(Number(p.seconds_billed)))}</td>
            <td>${p.state === 'free' ? '0' : p.quantity === null ? `up to ${p.units}` : `${p.quantity} of ${p.units}`}</td><td>${esc(PERIOD_STATE[p.state])}</td></tr>`).join('')}
        </tbody></table></div></section>` : ''}
        ${mine ? '' : `<section style="display:flex;flex-direction:column;gap:12px"><h2>Audit log of this rental</h2><div class="table"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Detail</th></tr></thead><tbody>
          ${(await d.rentals.admin.auditLog(100, r.id)).map((a) => `<tr><td class="small">${when(a.created_at)}</td><td class="small">${esc(a.actor_sub)}</td><td>${esc(a.action)}</td><td class="small muted">${esc(JSON.stringify(a.detail))}</td></tr>`).join('')}</tbody></table></div></section>`}
      </div>${mine ? await tokensBox(v) : ''}</div>`,
    });
  });

  // ------------------------------------------------------------------------------------------------------------------ actions
  type P = { Params: { id: string } };
  const act = (name: string, note: string, fn: (v: Viewer, id: string, b: Record<string, unknown>) => Promise<unknown>) =>
    app.post<P>(`/rentals/:id/${name}`, async (req, reply) => {
      const v = checkCsrf(req);
      await fn(v, req.params.id, body(req));
      return reply.redirect(`/rentals/${encodeURIComponent(req.params.id)}?notice=${note}`, 303);
    });
  act('stop', 'stopped', (v, id) => d.rentals.stop(user(v), id));
  act('resume', 'resumed', (v, id, b) => d.rentals.resume(user(v), id, b.periods));
  act('extend', 'extended', (v, id, b) => d.rentals.extend(user(v), id, b.periods, String(b.request_id ?? '')));
  act('restart', 'restarted', (v, id) => d.rentals.restart(user(v), id));
  act('rebuild', 'rebuild', (v, id) => d.rentals.rebuild(user(v), id));
  act('source', 'source', (v, id, b) => d.rentals.changeSource(user(v), id, b));
  act('push-on', 'push_on', (v, id) => d.rentals.autoDeploy(user(v), id, true));
  act('push-off', 'push_off', (v, id) => d.rentals.autoDeploy(user(v), id, false));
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

  const textPage = async (req: FastifyRequest<P>, reply: FastifyReply, title: string, content: string, up: [string, string]) => {
    const r = await d.rentals.owned(user(requireViewer(req)), req.params.id);
    return send(reply, {
      title, viewer: req.viewer, active: 'mine', body: `<div style="display:flex;flex-direction:column;gap:8px">${back(...up)}<h1>${esc(title)}</h1><p class="lead">${esc(r.label)}</p></div>
        ${content}`,
    });
  };
  app.get<P>('/rentals/:id/logs', async (req, reply) => {
    const out = await d.rentals.logs(user(requireViewer(req)), req.params.id);
    return textPage(req, reply, 'Logs', `<pre class="log">${esc(out || 'No output yet.')}</pre><div><a class="btn btn-ghost" href="/rentals/${esc(req.params.id)}/logs">Refresh</a></div>`, [`/rentals/${req.params.id}`, 'Rental']);
  });
  app.get<P>('/rentals/:id/builds', async (req, reply) => {
    const list = await d.rentals.builds(user(requireViewer(req)), req.params.id);
    return textPage(req, reply, 'Builds', list.length ? `<div class="table"><table><thead><tr><th>Started</th><th>Finished</th><th>Result</th><th>Version</th><th></th></tr></thead><tbody>
      ${list.map((b) => `<tr><td>${when(b.started_at)}</td><td>${when(b.finished_at)}</td><td>${esc(b.state)}<div class="small muted">${esc(b.message)}</div></td><td><code>${esc(b.commit?.slice(0, 12) ?? b.git_ref ?? 'default branch')}</code>${b.stack ? `<div class="small muted">built as ${esc(b.stack)}${b.root_dir ? ` in ${esc(b.root_dir)}` : ''}</div>` : ''}</td>
        <td><a href="/rentals/${esc(req.params.id)}/builds/${esc(b.id)}">Log</a></td></tr>`).join('')}</tbody></table></div>` : '<div class="card">No builds yet.</div>', [`/rentals/${req.params.id}`, 'Rental']);
  });
  app.get<{ Params: { id: string; build: string } }>('/rentals/:id/builds/:build', async (req, reply) => {
    const out = await d.rentals.buildLog(user(requireViewer(req)), req.params.id, req.params.build);
    return textPage(req, reply, 'Build log', `<pre class="log">${esc(out || 'No output yet.')}</pre>`, [`/rentals/${req.params.id}/builds`, 'Builds']);
  });

  // ------------------------------------------------------------------------------------------------------------------ JSON API
  const view = (r: Rental) => ({
    id: r.id, plan: r.plan_slug, backend: r.backend, state: r.state, label: r.label, message: r.message, endpoints: endpointsOf(r), paid_until: r.active_until,
    periods_used: r.periods_used, periods_planned: r.periods_planned, period: r.period, delete_after: r.delete_after, created_at: r.created_at,
  });
  app.get('/v1/plans', async () => ({ items: (await d.rentals.plans()).map(({ id: _id, active: _a, sort_order: _s, ...p }) => p) }));
  app.get('/v1/rentals', async (req) => ({ items: (await d.rentals.mine(requireViewer(req).sub)).map(view) }));
  app.get<P>('/v1/rentals/:id', async (req) => view(await d.rentals.owned(requireViewer(req), req.params.id)));
}
