import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { FEATURES } from '../backends/types.js';
import { ABUSE_CATEGORIES } from '../rentals/admin.js';
import type { Game, Image } from '../backends/types.js';
import { KEEP_COPY } from '../rentals/service.js';
import { BACKEND_LABEL, SLEEP_NOTE, type PageDeps, back, body, checkCsrf, csrf, helpers, notice, plural, price, resources, send, user } from './common.js';
import { esc } from './layout.js';

export function registerCatalogue(app: FastifyInstance, d: PageDeps): void {
  const { stubBanner, tokensBox } = helpers(d);

  app.get('/', async (req, reply) => {
    const plans = await d.rentals.plans();
    const paused = (await d.rentals.admin.controls()).filter((c) => c.paused);
    const groups = Object.keys(BACKEND_LABEL).map((b) => [b, plans.filter((p) => p.backend === b)] as const).filter(([, ps]) => ps.length);
    return send(reply, {
      title: 'Plans', viewer: req.viewer, active: 'catalogue', body: `
      <div style="display:flex;flex-direction:column;gap:8px"><h1>Rent what you need</h1>
      <p class="lead">Websites, Linux machines and game rooms, paid with your Crispr One tokens. Stop any time and pay only for the time you used.</p></div>
      ${notice(req)}${paused.map((c) => `<div class="notice err">${c.scope === '*' ? 'New rentals' : esc(BACKEND_LABEL[c.scope])} paused: ${esc(c.reason)}${req.viewer && c.allowed_subs.includes(req.viewer.sub) ? ' <b>You are on the list of people who may rent anyway.</b>' : ''}</div>`).join('')}${stubBanner()}
      <div class="row"><div style="flex:999 1 600px;min-width:0;display:flex;flex-direction:column;gap:32px">
      ${groups.length ? '' : '<div class="card">Nothing can be rented yet. The first plans open soon.</div>'}
      ${groups.map(([b, ps]) => `<section style="display:flex;flex-direction:column;gap:16px"><h2>${esc(BACKEND_LABEL[b])}</h2><div class="grid">
        ${ps.map((p) => `<a class="card" href="/plans/${esc(p.slug)}" style="text-decoration:none;color:#2B2B2B">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start"><div style="font-weight:700;font-size:16px;color:#4A4A4A">${esc(p.name)}</div><span class="tag">${esc(price(p))}</span></div>
          <div class="muted" style="font-size:14px;line-height:22px">${esc(p.description)}</div>
          <div class="small muted">${esc(resources(p.resources))}</div></a>`).join('')}
      </div></section>`).join('')}
      </div>${await tokensBox(req.viewer)}</div>`,
    });
  });

  // The "Host this" button of Campus Git: pick a plan, the repository is filled in.
  app.get<{ Querystring: { git_url?: string } }>('/deploy', async (req, reply) => {
    const git = String(req.query.git_url ?? '').slice(0, 500);
    const plans = (await d.rentals.plans()).filter((p) => p.backend === 'hosting');
    return send(reply, {
      title: 'Put it online', viewer: req.viewer, active: 'catalogue', body: `<div style="display:flex;flex-direction:column;gap:8px"><h1>Put it online</h1>
        <p class="lead" style="overflow-wrap:anywhere">${git ? esc(git) : 'Pick a plan for your repository.'}</p></div>
        ${plans.length ? `<div class="grid">${plans.map((p) => `<a class="card" href="/plans/${esc(p.slug)}?git_url=${encodeURIComponent(git)}" style="text-decoration:none;color:#2B2B2B">
          <b>${esc(p.name)}</b><div class="muted" style="font-size:14px;line-height:22px">${esc(p.description)}</div><div class="small muted">${esc(price(p))}</div></a>`).join('')}</div>`
          : '<div class="card">Hosting is not open yet.</div>'}`,
    });
  });

  const fields = (backend: string, offer: { games: Game[]; images: Image[] }, git = ''): string => {
    const hint = (t: string) => `<span class="small muted" style="font-weight:400">${t}</span>`;
    if (backend === 'hosting') {
      return `<label>Site name<input name="app" required minlength="3" maxlength="32" pattern="[a-z][a-z0-9\\-]*[a-z0-9]" placeholder="my-portfolio" autocomplete="off">${hint(`Your site will be at <code>&lt;name&gt;.${esc(d.rentals.k.s.appsDomain)}</code>.`)}</label>
        <label>Git repository<input name="git_url" type="url" required value="${esc(git)}" placeholder="https://git.example/you/site.git" autocomplete="off">${hint('A public https repository. We recognise most Node.js, Python, Go, Java and PHP projects and plain websites. For anything else, add a <code>Dockerfile</code>.' + (d.templateUrl ? ` For a website you can <a href="${esc(d.templateUrl)}" rel="noopener">start from our template</a>.` : ''))}</label>
        <label>Branch, tag or commit (optional)<input name="git_ref" placeholder="main" autocomplete="off"></label>
        <label>App folder (optional)<input name="root_dir" maxlength="200" placeholder="frontend" autocomplete="off">${hint('Only when the app is not in the top folder of the repository.')}</label>
        <details><summary>What your app must do</summary><ul class="small muted" style="padding-left:20px">
          <li>Listen on <code>0.0.0.0</code> and on the port in the <code>PORT</code> variable.</li>
          <li>Write only to <code>/data</code> (kept) and <code>/tmp</code> (lost at a restart). SQLite files and uploads belong in <code>/data</code>.</li>
          <li>Reach the internet only on ports 80 and 443. A database elsewhere on another port does not work; choose a plan with a database.</li>
          <li>Variables exist when the app runs, not while it is built. <code>VITE_...</code> and <code>NEXT_PUBLIC_...</code> values belong in <code>.env.production</code> in the repository; every visitor can see them anyway.</li>
          <li>Database migrations do not run by themselves. A <code>Procfile</code> can do it: <code>web: python manage.py migrate &amp;&amp; gunicorn mysite.wsgi --bind 0.0.0.0:$PORT</code></li></ul></details>
        ${FEATURES[backend]!.env ? `<label>Environment variables (optional)<textarea name="env" placeholder="API_KEY=...&#10;GREETING=hello" autocomplete="off" spellcheck="false"></textarea>${hint('One <code>NAME=value</code> per line. We pass the values on and keep only the names.')}</label>` : ''}
        <p class="small muted" style="margin:0">${SLEEP_NOTE}</p>`;
    }
    if (backend === 'linux-instances') {
      return `<fieldset><legend>System</legend>${offer.images.map((i, n) => `<label class="check"><input type="radio" name="image" required value="${esc(i.id)}"${n ? '' : ' checked'}><span><b>${esc(i.name)}</b>${i.note ? `<br>${hint(esc(i.note))}` : ''}</span></label>`).join('')
        || '<span class="small muted">No system can be chosen at the moment. Please try again later.</span>'}</fieldset>
        <label>SSH public key<textarea name="ssh_public_key" required placeholder="ssh-ed25519 AAAA... you@laptop" spellcheck="false"></textarea>${hint('The contents of <code>~/.ssh/id_ed25519.pub</code>, never the private key. No key yet? Run <code>ssh-keygen -t ed25519</code>. The key cannot be changed later.')}</label>`;
    }
    return `<label>Game<select name="game">${offer.games.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></label>
      <label>Room name<input name="name" required minlength="2" maxlength="32" placeholder="Friday night"></label>`;
  };

  app.get<{ Params: { slug: string }; Querystring: { git_url?: string } }>('/plans/:slug', async (req, reply) => {
    const p = await d.rentals.plan(req.params.slug);
    const git = String(req.query.git_url ?? '').slice(0, 500);
    const v = req.viewer;
    const exempt = v ? d.rentals.isExempt(user(v)) : false;
    const cap = p.resources.max_runtime_seconds ? Math.floor(p.resources.max_runtime_seconds / (p.period === 'hour' ? 3600 : 86_400)) : p.max_periods;
    const max = Math.min(p.max_periods, cap);
    const choices = [...new Set([...Array.from({ length: Math.min(max, 12) }, (_, i) => i + 1), 24, 30, 48, 72, 168, max])].filter((n) => n <= max).sort((a, b) => a - b);
    const form = v
      ? `<form method="post" action="/plans/${esc(p.slug)}/rent" class="card" style="gap:16px" autocomplete="off">
          ${csrf(v)}<input type="hidden" name="request_id" value="${randomUUID()}">${fields(p.backend, { games: p.backend === 'game-lobbies' ? await d.rentals.games() : [], images: p.backend === 'linux-instances' ? await d.rentals.images() : [] }, git)}
          <label>How long<select name="periods">${choices.map((n) => `<option value="${n}">${plural(n, p.period)}${exempt ? '' : ` · about ${plural(n * p.display_tokens_per_period, 'token')} in total`}</option>`).join('')}</select>
          <span class="small muted" style="font-weight:400">You can extend it or stop it early at any time.</span></label>
          <div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center"><button class="btn btn-primary" type="submit">Rent ${esc(p.name)}</button>
          <span class="small muted">${exempt ? 'Free for teachers.' : `${plural(p.display_tokens_per_period, 'token')} reserved now, for the first ${esc(p.period)}.`}</span></div></form>`
      : `<div class="card"><p style="margin:0">Sign in with Crispr One to rent this.</p><a class="btn btn-primary" href="/login?return_to=${encodeURIComponent(`/plans/${p.slug}${git ? `?git_url=${encodeURIComponent(git)}` : ''}`)}" style="align-self:flex-start">Sign in</a></div>`;
    const keep = d.rentals.k.s.stoppedKeepDays;
    return send(reply, {
      title: p.name, viewer: v, active: 'catalogue', body: `<div style="display:flex;flex-direction:column;gap:8px">${back('/', 'All plans')}
        <h1>${esc(p.name)}</h1><p class="lead">${esc(p.description)}</p></div>
      <div class="row"><div style="flex:999 1 560px;min-width:0;display:flex;flex-direction:column;gap:24px">
        <div class="card"><dl><dt>Price</dt><dd>${esc(price(p))}${exempt ? ' (free for you)' : ''}</dd><dt>Resources</dt><dd>${esc(resources(p.resources))}</dd>
          <dt>Network</dt><dd>${esc(p.resources.egress_mbps)} Mbit/s out</dd><dt>Longest booking</dt><dd>${esc(plural(max, p.period))}</dd>
          <dt>After it stops</dt><dd>Your data is kept for ${plural(keep, 'day')} free of charge, then deleted.${p.backend === 'game-lobbies' ? '' : ` ${d.rentals.exports.on ? 'You can download an export before.' : KEEP_COPY}`}</dd></dl></div>
        ${form}</div>${await tokensBox(v)}</div>`,
    });
  });

  app.post<{ Params: { slug: string } }>('/plans/:slug/rent', async (req, reply) => {
    const v = checkCsrf(req);
    const { rental, envLost } = await d.rentals.rent(user(v), req.params.slug, body(req), String(body(req).request_id ?? ''));
    return reply.redirect(`/rentals/${rental.id}?notice=${envLost ? 'env_lost' : 'rented'}`, 303);
  });

  // ------------------------------------------------------------------------------------------------------------------ report abuse
  app.get<{ Querystring: { target?: string } }>('/report', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect(`/login?return_to=${encodeURIComponent('/report')}`, 303);
    return send(reply, {
      title: 'Report abuse', viewer: v, body: `<div style="display:flex;flex-direction:column;gap:8px"><h1>Report abuse</h1>
        <p class="lead">Tell the club about a rented site, machine or room that harms others. Only the admins see who reported.</p></div>
      <form method="post" action="/report" class="card" style="gap:16px;max-width:720px">${csrf(v)}
        <label>What is it about?<input name="target" required maxlength="500" placeholder="https://name.${esc(d.rentals.k.s.appsDomain)}/page" value="${esc(String(req.query.target ?? '').slice(0, 500))}"></label>
        <label>Kind<select name="category">${ABUSE_CATEGORIES.map((c) => `<option value="${c}">${c[0]!.toUpperCase()}${c.slice(1)}</option>`).join('')}</select></label>
        <label>What happened?<textarea name="detail" required minlength="10" maxlength="4000"></textarea></label>
        <button class="btn btn-primary" type="submit" style="align-self:flex-start">Send report</button></form>`,
    });
  });
  app.post('/report', async (req, reply) => {
    const v = checkCsrf(req);
    await d.rentals.admin.report(user(v), body(req));
    return reply.redirect('/?notice=reported', 303);
  });
}
