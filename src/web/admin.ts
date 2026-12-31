import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BACKENDS } from '../config.js';
import { HttpProblem } from '../problem.js';
import { PROBLEM_LABEL } from '../rentals/problems.js';
import { ALL_STATES, LIVE_STATES } from '../rentals/service.js';
import { BACKEND_LABEL, type PageDeps, type Viewer, back, body, checkCsrf, csrf, helpers, notice, plural, reasonText, requireViewer, resources, send as sendPage, status, user } from './common.js';
import { esc } from './layout.js';

export function registerAdmin(app: FastifyInstance, d: PageDeps): void {
  const { when } = helpers(d);
  const send = (reply: Parameters<typeof sendPage>[0], o: Parameters<typeof sendPage>[1]) => sendPage(reply, { ...o, body: `<div class="adm">${o.body}</div>` });
  const admin = d.rentals.admin;

  const requireAdmin = (req: FastifyRequest): Viewer => {
    const v = requireViewer(req);
    if (!v.roles.includes('admin')) throw new HttpProblem(403, 'forbidden', 'Admins only');
    if (d.adminRequireMfa && !v.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required', 'Sign in again with your second factor to use the admin screens.');
    return v;
  };
  const select = (name: string, options: readonly string[], cur?: string) => `<select name="${name}"><option value="">any</option>${options.map((o) => `<option${o === cur ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const reason = '<input name="reason" required maxlength="300" placeholder="reason" aria-label="Reason">';
  const tabs = `<div style="display:flex;flex-wrap:wrap;gap:12px"><a class="btn btn-ghost" href="/admin">Rentals</a><a class="btn btn-ghost" href="/admin/reports">Abuse reports</a><a class="btn btn-ghost" href="/admin/plans">Plans and prices</a><a class="btn btn-ghost" href="/admin/audit">Audit log</a></div>`;

  app.get<{ Querystring: { state?: string; owner?: string; backend?: string; problems?: string } }>('/admin', async (req, reply) => {
    if (!req.viewer) return reply.redirect(`/login?return_to=${encodeURIComponent(req.query.problems ? '/admin?problems=1' : '/admin')}`, 303);
    const v = requireAdmin(req);
    const q = req.query;
    const [found, counts, controls, usage, reports] = await Promise.all([admin.problems(), d.rentals.counts(), admin.controls(), d.rentals.metering.status(), admin.reports()]);
    const problem = new Map(found.map((p) => [p.id, p]));
    const list = await (q.problems ? admin.byIds([...problem.keys()]) : admin.list(q));
    const metering = (scope: string) => {
      const u = usage.find((x) => x.backend === scope);
      return u ? `Usage last read ${u.last_ok_at ? when(u.last_ok_at) : 'never'}${u.last_error ? `. Problem: ${esc(u.last_error)}` : ''}` : '';
    };
    return send(reply, {
      title: 'Admin', viewer: v, active: 'admin', body: `<div style="display:flex;flex-direction:column;gap:8px"><h1>Rentals admin</h1><p class="lead">Every action here is recorded.</p></div>
      ${tabs}${notice(req)}
      ${reports.length ? `<div class="notice err"><a href="/admin/reports">${plural(reports.length, 'open abuse report')}</a></div>` : ''}
      ${q.problems ? `<div class="notice info"><b>Only rentals with a problem.</b> <a href="/admin">Show all</a></div>` : found.length ? `<div class="notice err"><a href="/admin?problems=1">${plural(found.length, 'rental')} with a problem</a></div>` : ''}
      <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">${ALL_STATES.map((s) => `<div class="card" style="gap:8px;padding:16px"><div>${status(s)}</div><div class="big" style="font-size:32px">${esc(counts[s] ?? 0)}</div></div>`).join('')}</div>
      <section style="display:flex;flex-direction:column;gap:12px"><h2>Kill switches</h2><div class="table"><table><thead><tr><th>Platform</th><th>State</th><th>Switch</th></tr></thead><tbody>
        ${controls.map((c) => `<tr><td><b>${c.scope === '*' ? 'Everything' : esc(BACKEND_LABEL[c.scope])}</b><div class="small muted">${metering(c.scope)}</div></td>
          <td>${c.paused ? `${status('stopped')}<div class="small muted">${esc(c.reason)}<br>${when(c.updated_at)} by ${esc(c.updated_by)}${c.allowed_subs.length ? `<br><b>${plural(c.allowed_subs.length, 'person', 'people')} may still rent</b>` : ''}</div>` : 'Open'}</td>
          <td><form method="post" action="/admin/controls" class="inline">${csrf(v)}<input type="hidden" name="scope" value="${esc(c.scope)}">
            ${c.paused ? '<button class="btn btn-ghost" name="do" value="open" type="submit">Open again</button>' : `${reason}<button class="btn btn-ghost" name="do" value="pause" type="submit">Pause new rentals</button>`}
            </form>${c.paused ? `<details><summary>Who may rent anyway (${c.allowed_subs.length})</summary><form method="post" action="/admin/controls/allow" class="tools">${csrf(v)}<input type="hidden" name="scope" value="${esc(c.scope)}">
              <label>User ids, one per line<textarea name="subs" spellcheck="false" autocomplete="off">${esc(c.allowed_subs.join('\n'))}</textarea></label>
              <span class="small muted">For example to test alone. Yours is <code>${esc(v.sub)}</code>. ${c.scope === '*' ? 'A platform that is paused by itself needs its own list.' : 'If "Everything" is paused too, they must also be on that list.'} The list is emptied when you open it again.</span>
              <button class="btn btn-ghost" type="submit" style="align-self:flex-start">Save the list</button></form></details>` : `<details class="danger"><summary>Pause and stop everything running</summary><form method="post" action="/admin/controls" class="inline">${csrf(v)}<input type="hidden" name="scope" value="${esc(c.scope)}">${reason}
              <button class="btn btn-danger" name="do" value="stop" type="submit">Stop all now</button></form></details>`}</td></tr>`).join('')}
        </tbody></table></div><p class="muted small" style="margin:0">Stopping keeps the data. Members cannot start a rental again that an admin stopped, until it is unlocked.</p></section>
      <form method="get" action="/admin" class="inline card" style="flex-direction:row">
        <label>State ${select('state', ALL_STATES, q.state)}</label><label>Platform ${select('backend', BACKENDS, q.backend)}</label>
        <label>Member (user id)<input name="owner" value="${esc(q.owner ?? '')}"></label>
        <button class="btn btn-ghost" type="submit" style="align-self:flex-end">Filter</button></form>
      ${q.owner ? `<section class="card"><h2>Kill switch for this member</h2><form method="post" action="/admin/users/stop" class="inline">${csrf(v)}<input type="hidden" name="owner_sub" value="${esc(q.owner)}">${reason}
        <button class="btn btn-danger" type="submit">Stop all their rentals</button></form></section>` : ''}
      <div class="table"><table><thead><tr><th>Rental</th><th>Member</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td><a href="/rentals/${esc(r.id)}" style="font-weight:700">${esc(r.plan_name)}</a><div class="small muted">${esc(r.label)}</div><div class="small muted"><code>${esc(r.id.slice(0, 8))}</code> · ${esc(r.backend)}</div></td>
        <td><a href="/admin?owner=${encodeURIComponent(r.owner_sub)}">${esc(r.owner_email ?? r.owner_sub)}</a>${r.token_exempt ? '<div class="small muted">free</div>' : ''}</td>
        <td>${status(r.state)}${r.admin_locked ? ' <span class="tag">locked</span>' : ''}${problem.has(r.id) ? `<div class="small" style="margin-top:6px;color:#8A1F17"><b>${PROBLEM_LABEL[problem.get(r.id)!.problem]}</b> since ${when(problem.get(r.id)!.since)}</div>` : ''}<div class="small muted" style="margin-top:6px">${esc(r.stop_reason ? reasonText(r.stop_reason) : r.stop_requested_at ? r.message : '')}</div></td><td class="small">${when(r.created_at)}</td>
        <td>${LIVE_STATES.includes(r.state) ? `<form method="post" action="/admin/rentals/${esc(r.id)}/stop" class="inline">${csrf(v)}${reason}<button class="btn btn-danger" type="submit">Force stop</button></form>`
          : r.state === 'deleted' ? '' : `${r.admin_locked ? `<form method="post" action="/admin/rentals/${esc(r.id)}/unlock" class="inline">${csrf(v)}<button class="btn btn-ghost" type="submit">Unlock</button></form>` : ''}
            <details class="danger"><summary>Delete with all data</summary><form method="post" action="/admin/rentals/${esc(r.id)}/delete" class="inline">${csrf(v)}${reason}<button class="btn btn-danger" type="submit">Delete</button></form></details>`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No rentals match.</td></tr>'}
      </tbody></table></div>`,
    });
  });

  app.get<{ Querystring: { state?: string } }>('/admin/reports', async (req, reply) => {
    if (!req.viewer) return reply.redirect('/login?return_to=/admin/reports', 303);
    const v = requireAdmin(req);
    const state = ['open', 'resolved', 'dismissed'].includes(req.query.state ?? '') ? req.query.state! : 'open';
    const list = await admin.reports(state);
    return send(reply, {
      title: 'Abuse reports', viewer: v, active: 'admin', body: `<h1>Abuse reports</h1>${tabs}${notice(req)}
      <div style="display:flex;gap:16px;font-size:14px">${['open', 'resolved', 'dismissed'].map((s) => (s === state ? `<b>${s}</b>` : `<a href="/admin/reports?state=${s}">${s}</a>`)).join('')}</div>
      ${list.map((a) => `<div class="card"><div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center"><span class="tag">${esc(a.category)}</span><b style="overflow-wrap:anywhere">${esc(a.target)}</b><span class="small muted">${when(a.created_at)}</span></div>
        <p style="margin:0;font-size:14px;line-height:22px;white-space:pre-wrap;overflow-wrap:anywhere">${esc(a.detail)}</p>
        <div class="small muted">Reported by ${esc(a.reporter_sub ?? 'a closed account')}. ${a.rental_id ? `About <a href="/rentals/${esc(a.rental_id)}">${esc(a.rental_label)}</a> (${esc(a.rental_state)}), member <a href="/admin?owner=${encodeURIComponent(a.owner_sub ?? '')}">${esc(a.owner_sub)}</a>.` : 'No rental matches this address.'}</div>
        ${a.state === 'open' ? `<form method="post" action="/admin/reports/${esc(a.id)}" class="inline">${csrf(v)}<input name="note" required maxlength="300" placeholder="what you decided and why" aria-label="Decision" style="flex:1 1 260px">
          ${a.rental_id ? '<button class="btn btn-danger" name="do" value="stop" type="submit">Stop the rental</button>' : ''}<button class="btn btn-ghost" name="do" value="resolve" type="submit">Resolved</button><button class="btn btn-ghost" name="do" value="dismiss" type="submit">Dismiss</button></form>`
          : `<div class="small">${esc(a.state)} by ${esc(a.handled_by)} ${when(a.handled_at)}: ${esc(a.resolution)}</div>`}</div>`).join('') || '<div class="card">Nothing here.</div>'}`,
    });
  });

  app.get('/admin/plans', async (req, reply) => {
    if (!req.viewer) return reply.redirect('/login?return_to=/admin/plans', 303);
    const v = requireAdmin(req);
    const num = (label: string, name: string, value: unknown) => `<label>${label}<input name="${name}" type="number" required value="${esc(value)}"></label>`;
    return send(reply, {
      title: 'Plans', viewer: v, active: 'admin', body: `<h1>Plans and prices</h1>${tabs}${notice(req)}
      <div class="notice info small">Changes apply to new rentals; running ones keep their terms. We send <b>units</b> to the ledger, and the ledger's own rule decides the tokens per unit. "Tokens shown" must match that rule, or members see a wrong price.</div>
      ${(await admin.allPlans()).map((p) => `<details class="card"><summary>${esc(BACKEND_LABEL[p.backend])}: ${esc(p.name)} <span class="tag">${esc(p.display_tokens_per_period)} / ${esc(p.period)}</span>${p.active ? '' : ' <span class="tag">hidden</span>'}<span class="small muted">${esc(resources(p.resources))}</span></summary>
        <form method="post" action="/admin/plans/${esc(p.slug)}" class="tools">${csrf(v)}
          <label>Name<input name="name" required maxlength="80" value="${esc(p.name)}"></label><label>Description<textarea name="description" required maxlength="500">${esc(p.description)}</textarea></label>
          <div class="fields">${num(`Units per ${esc(p.period)}`, 'units_per_period', p.units_per_period)}${num(`Tokens shown per ${esc(p.period)}`, 'display_tokens_per_period', p.display_tokens_per_period)}${num(`Longest booking (${esc(p.period)}s)`, 'max_periods', p.max_periods)}
            <label>Running hours per week (empty: no limit)<input name="weekly_hours" type="number" min="1" max="168" value="${esc(p.weekly_hours)}"></label>
            ${num('CPU (1000 = one)', 'cpu_millicores', p.resources.cpu_millicores)}${num('Memory (MiB)', 'memory_mib', p.resources.memory_mib)}${num('Storage (GiB)', 'storage_gib', p.resources.storage_gib)}${num('Network (Mbit/s)', 'egress_mbps', p.resources.egress_mbps)}${num('Processes', 'max_processes', p.resources.max_processes)}</div>
          <label class="check"><input type="checkbox" name="active"${p.active ? ' checked' : ''}>Offered to members</label>
          <button class="btn btn-dark" type="submit" style="align-self:flex-start">Save</button></form></details>`).join('')}`,
    });
  });

  app.get('/admin/audit', async (req, reply) => {
    if (!req.viewer) return reply.redirect('/login?return_to=/admin/audit', 303);
    const v = requireAdmin(req);
    return send(reply, {
      title: 'Audit log', viewer: v, active: 'admin', body: `${back('/admin', 'Admin')}<h1>Audit log</h1><p class="lead">The latest 500 entries. They cannot be changed or removed.</p>
      <div class="table"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Rental</th><th>Detail</th></tr></thead><tbody>
        ${(await admin.auditLog(500)).map((a) => `<tr><td class="small">${when(a.created_at)}</td><td class="small">${esc(a.actor_sub)}</td><td>${esc(a.action)}</td><td class="small">${a.rental_id ? `<a href="/rentals/${esc(a.rental_id)}"><code>${esc(a.rental_id.slice(0, 8))}</code></a>` : ''}</td><td class="small muted" style="overflow-wrap:anywhere">${esc(JSON.stringify(a.detail))}</td></tr>`).join('')}
      </tbody></table></div>`,
    });
  });

  // ------------------------------------------------------------------------------------------------------------------ actions
  const act = (path: string, fn: (v: Viewer, b: Record<string, unknown>, id: string) => Promise<string>) =>
    app.post<{ Params: { id: string } }>(path, async (req, reply) => {
      const v = (checkCsrf(req), requireAdmin(req));
      return reply.redirect(await fn(v, body(req), req.params.id), 303);
    });
  const said = (b: Record<string, unknown>) => String(b.reason ?? '');
  act('/admin/rentals/:id/stop', async (v, b, id) => { await admin.stop(user(v), id, said(b)); return '/admin?notice=admin_stopping'; });
  act('/admin/rentals/:id/unlock', async (v, _b, id) => { await admin.unlock(user(v), id); return '/admin?notice=admin_done'; });
  act('/admin/rentals/:id/delete', async (v, b, id) => { await admin.remove(user(v), id, said(b)); return '/admin?notice=admin_done'; });
  act('/admin/users/stop', async (v, b) => {
    const owner = String(b.owner_sub ?? '').trim();
    if (!owner) throw new HttpProblem(400, 'invalid_request', 'Member id required');
    await admin.stopUser(user(v), owner, said(b));
    return `/admin?owner=${encodeURIComponent(owner)}&notice=admin_stopping`;
  });
  act('/admin/controls', async (v, b) => {
    if (!['open', 'pause', 'stop'].includes(String(b.do))) throw new HttpProblem(400, 'invalid_request', 'Unknown action');
    await admin.control(user(v), String(b.scope), b.do !== 'open', said(b), b.do === 'stop');
    return `/admin?notice=${b.do === 'stop' ? 'admin_stopping' : 'admin_done'}`;
  });
  act('/admin/controls/allow', async (v, b) => { await admin.allowWhilePaused(user(v), String(b.scope), String(b.subs ?? '')); return '/admin?notice=admin_done'; });
  act('/admin/reports/:id', async (v, b, id) => {
    if (!['stop', 'resolve', 'dismiss'].includes(String(b.do))) throw new HttpProblem(400, 'invalid_request', 'Unknown action');
    await admin.handleReport(user(v), id, { dismiss: b.do === 'dismiss', stop: b.do === 'stop', note: String(b.note ?? '') });
    return '/admin/reports?notice=admin_done';
  });
  act('/admin/plans/:id', async (v, b, slug) => { await admin.editPlan(user(v), slug, b); return '/admin/plans?notice=admin_done'; });
}
