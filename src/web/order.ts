import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';
import { ABUSE_CATEGORIES } from '../rentals/admin.js';
import type { Kind, Plan } from '../rentals/service.js';
import { type PageDeps, type Viewer, body, checkCsrf, csrf, helpers, notice, planSize, planUse, send, tokensPerWeek, user } from './common.js';
import { esc } from './layout.js';

type Form = Record<string, unknown>;
type OrderKind = Extract<Kind, 'website' | 'game' | 'linux'>;
const SAMPLE = 'my-project';
const PATH: Record<OrderKind, string> = { website: '/hosting', game: '/games', linux: '/linux' };

/** The three pages where something is ordered. An order that is refused comes back with everything that was typed. */
export function registerOrder(app: FastifyInstance, d: PageDeps): void {
  const { stubBanner } = helpers(d);
  const domain = d.rentals.k.s.appsDomain;
  const val = (f: Form, k: string) => esc(typeof f[k] === 'string' ? f[k] : '');

  const field = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<input name="${k}" value="${val(f, k)}" autocomplete="off" ${attr}>${help ? `<small>${help}</small>` : ''}</label>`;
  const area = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<textarea name="${k}" autocomplete="off" spellcheck="false" ${attr}>${val(f, k)}</textarea>${help ? `<small>${help}</small>` : ''}</label>`;

  const planList = (plans: Plan[], chosen: string) => `<section class="blk"><h2 class="s">Plan</h2><div class="plans" role="radiogroup" aria-label="Plan">${plans.map((p) => `<label class="pl"><input type="radio" name="plan" id="p-${esc(p.slug)}" value="${esc(p.slug)}" required${p.slug === chosen ? ' checked' : ''}><b>${esc(p.name)}</b><span class="res">${esc(planSize(p))}</span><span class="for">${esc(planUse(p))}</span><span class="pr">${p.display_tokens_per_period ? `${p.display_tokens_per_period} token${p.display_tokens_per_period === 1 ? '' : 's'}<small>per week</small>` : 'Free'}</span></label>`).join('')}</div></section>`;

  /** One summary per plan; the style sheet shows the one that is chosen, so it needs no script. */
  const summary = (plans: Plan[], rows: (p: Plan) => [string, string][], button: string, link: [string, string]) => `<aside class="sumw"><style>${plans.map((p) => `.oform:has(#p-${p.slug}:checked) .s-${p.slug}{display:flex}`).join('')}</style><div class="card sum">${plans.map((p) => `<div class="psum s-${esc(p.slug)}"><h2 class="s">${esc(p.name)} plan</h2><dl>${rows(p).map(([a, b]) => `<div><dt>${a}</dt><dd>${b}</dd></div>`).join('')}<div class="tot"><dt>Price</dt><dd>${tokensPerWeek(p.display_tokens_per_period)}</dd></div></dl></div>`).join('')}${button}</div><a class="link ext" style="font-size:14px" href="${link[1]}">${link[0]}</a></aside>`;

  const keep = d.rentals.k.s.stoppedKeepDays;
  const submit = (v: Viewer | undefined, path: string, text: string) => (v ? `<button class="btn pri" type="submit">${text}</button>` : `<a class="btn pri" href="/login?return_to=${encodeURIComponent(path)}">Sign in to continue</a>`);
  const pausedNote = async (v: Viewer | undefined, backend: string) => (await d.rentals.admin.controls()).filter((c) => c.paused && (c.scope === '*' || c.scope === backend))
    .map((c) => `<div class="warnb">New rentals are paused: ${esc(c.reason)}${v && c.allowed_subs.includes(v.sub) ? ' <b>You are on the list of people who may rent anyway.</b>' : ''}</div>`).join('');
  const refused = (p?: HttpProblem) => (p ? `<div class="err" role="alert" tabindex="-1" autofocus><b>${esc(p.title)}.</b> ${esc(p.detail ?? '')}</div>` : '');

  const hostingForm = async (v: Viewer | undefined, kind: 'website' | 'game', f: Form): Promise<string> => {
    const game = kind === 'game';
    const plans = (await d.rentals.plans()).filter((p) => p.backend === 'hosting' && p.period === 'week' && (!game || p.display_tokens_per_period > 0));
    if (!plans.length) return '<div class="note">Hosting is not open yet.</div>';
    const chosen = plans.find((p) => p.slug === f.plan)?.slug ?? plans[0]!.slug;
    const image = f.src === 'image';
    return `<form class="oform" method="post" action="${PATH[kind]}">${v ? csrf(v) : ''}<input type="hidden" name="request_id" value="${randomUUID()}">
      ${planList(plans, chosen)}
      <div class="order"><div style="min-width:0"><section class="blk"><h2 class="s">Source</h2><div class="form">
        <div class="seg" role="radiogroup" aria-label="Source"><label><input type="radio" name="src" id="src-git" value="git"${image ? '' : ' checked'}>Git repository</label><label><input type="radio" name="src" id="src-image" value="image"${image ? ' checked' : ''}>Docker image</label></div>
        <div class="form if-git">${field(f, 'git_url', 'Repository address', 'inputmode="url" maxlength="500" placeholder="https://github.com/you/project"', `The repository must be public. An existing Dockerfile is used. Otherwise Node.js, Python, Go, Java, PHP and static websites are detected automatically.${d.templateUrl ? ` <a href="${esc(d.templateUrl)}" rel="noopener">Start from a template</a>` : ''}`)}
          <div class="pair">${field(f, 'root_dir', 'Application folder (optional)', 'maxlength="200" placeholder="backend"')}${field(f, 'git_ref', 'Branch (optional)', 'maxlength="200" placeholder="main"')}</div></div>
        <div class="form if-image">${field(f, 'docker_image', 'Image address', 'maxlength="250" autocapitalize="none" placeholder="docker.io/name/app:1.0"', 'Public images up to 2 GB that run without administrator rights.')}${field(f, 'port', 'Application port', 'inputmode="numeric" maxlength="5" placeholder="8080"')}</div>
        ${area(f, 'env', 'Environment variables (optional)', 'rows="3" placeholder="API_URL=https://api.example.org"', 'One per line, NAME=value. Values are stored encrypted by the hosting platform and are never displayed again.')}</div></section>
      <section class="blk"><h2 class="s">Address</h2><div class="form">${field(f, 'app', game ? 'Server name' : 'Website name', `required minlength="3" maxlength="32" placeholder="my-project" autocapitalize="none" data-address="${esc(domain)}"`, '3 to 32 characters: lowercase letters, digits and hyphens.')}
        <div class="addr" id="addr" aria-live="polite">Your address: <b>https://${SAMPLE}.${esc(domain)}</b></div></div></section></div>
      ${summary(plans, (p) => [['Term', p.display_tokens_per_period ? '1 week, renewable' : '7 days, renewable'], ['Files kept', `${keep} days after the term`]], submit(v, PATH[kind], game ? 'Deploy game server' : 'Deploy website'),
    game ? ['How to publish a game', '/docs#games'] : ['Prepare your application for deployment', '/docs#dockerfile'])}</div></form>`;
  };

  const hosting = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    return send(reply.status(p?.status ?? 200), {
      title: 'Hosting', viewer: v, active: 'hosting', body: `<div class="head"><div><h1 class="t">Hosting</h1><p class="lead">Deploy a website or application from a Git repository or a Docker image. It receives its own address on the campus network.</p></div></div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'hosting')}
      <h2 class="t" style="margin:0;font-size:26px;line-height:34px;color:#4A4A4A">Deploy a website</h2>${await hostingForm(v, 'website', f)}`,
    });
  };

  const games = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    return send(reply.status(p?.status ?? 200), {
      title: 'Game Lobbies', viewer: v, active: 'games', body: `<div class="head"><div><h1 class="t">Game Lobbies</h1><p class="lead">Play games created by students, or publish your own.</p></div></div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'hosting')}
      <div class="head"><h2 class="t" style="margin:0;font-size:26px;line-height:34px;color:#4A4A4A">Publish a game</h2><a class="link ext" href="/docs#games">How it works</a></div>${await hostingForm(v, 'game', f)}`,
    });
  };

  const linux = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    const plans = (await d.rentals.plans()).filter((x) => x.backend === 'linux-instances' && x.period === 'week');
    const images = plans.length ? await d.rentals.images() : [];
    const mine = v ? await d.rentals.mine(v.sub) : [];
    const hasFree = mine.some((r) => r.kind === 'linux' && d.rentals.isLive(r) && r.period === 'week' && r.price_per_period === 0);
    const chosen = plans.find((x) => x.slug === f.plan)?.slug ?? plans[0]?.slug ?? '';
    const free = plans.filter((x) => !x.display_tokens_per_period);
    // A system that is too big for a plan is greyed out while that plan is chosen; the server refuses it in any case.
    const grey = plans.flatMap((x) => x.excluded_images.map((i) => `.oform:has(#p-${x.slug}:checked) [data-os="${i.replace(/[^a-z0-9.-]/g, '')}"]{opacity:.6;pointer-events:none}`)).join('');
    const button = submit(v, '/linux', 'Start instance');
    return send(reply.status(p?.status ?? 200), {
      title: 'Linux Playground', viewer: v, active: 'linux', body: `<div class="head"><div><h1 class="t">Linux Playground</h1><p class="lead">A personal Linux system with full administrator access, reachable over SSH.</p></div></div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'linux-instances')}
      ${plans.length ? `<form class="oform" method="post" action="/linux">${v ? csrf(v) : ''}<input type="hidden" name="request_id" value="${randomUUID()}">${planList(plans, chosen)}
      <div class="order"><div style="min-width:0"><section class="blk"><h2 class="s">Operating system</h2>${grey ? `<style>${grey}</style>` : ''}<div class="os" role="radiogroup" aria-label="Operating system">${images.map((i, n) => `<label data-os="${esc(i.id)}"><input type="radio" name="image" required value="${esc(i.id)}"${(f.image ?? images[0]!.id) === i.id || (!images.some((x) => x.id === f.image) && !n) ? ' checked' : ''}><span><b>${esc(i.name)}</b>${i.note ? `<small>${esc(i.note)}</small>` : ''}</span></label>`).join('') || '<p class="fine">No system can be chosen at the moment. Please try again later.</p>'}</div></section>
      <section class="blk"><h2 class="s">Access</h2>${area(f, 'ssh_public_key', 'SSH public key', 'rows="3" required placeholder="ssh-ed25519 AAAA..."', 'Paste the content of the file ending in .pub. <a class="link" href="/docs#ssh">Create an SSH key</a>')}</section></div>
      ${hasFree ? `<style>${free.map((x) => `.oform:has(#p-${x.slug}:checked) .go{display:none}`).join('')}.busyfree{display:none}${free.map((x) => `.oform:has(#p-${x.slug}:checked) .busyfree{display:contents}`).join('')}</style>` : ''}
      ${summary(plans, (x) => [['Running time', x.weekly_hours ? `${x.weekly_hours} hours per week` : 'Not limited'], ['Files deleted', `${keep} days after the term`]],
    `<div class="stack go">${button}</div>${hasFree ? '<div class="busyfree"><button class="btn" type="button" disabled>Delete your free instance first</button><p class="fine">Only one free instance is allowed, including paused ones. <a class="link" href="/rentals">Go to My Rentals</a></p></div>' : ''}`, ['Get started with Linux Playground', '/docs#linux'])}</div></form>`
        : '<div class="note">The Linux Playground is not open yet.</div>'}`,
    });
  };

  const PAGE = { website: hosting, game: games, linux } as const;
  for (const kind of Object.keys(PATH) as OrderKind[]) {
    app.get<{ Querystring: { git_url?: string; plan?: string } }>(PATH[kind], (req, reply) => PAGE[kind](req, reply, { git_url: String(req.query.git_url ?? '').slice(0, 500), plan: req.query.plan }));
    app.post(PATH[kind], async (req, reply) => {
      const v = checkCsrf(req);
      const f = body(req);
      try {
        const { rental, envLost } = await d.rentals.rent(user(v), String(f.plan ?? ''), { ...f, kind }, String(f.request_id ?? ''));
        return await reply.redirect(`/rentals?open=${rental.id}&notice=${envLost ? 'env_lost' : 'rented'}#r-${rental.id}`, 303);
      } catch (e) {
        if (!(e instanceof HttpProblem)) throw e;
        v.balance = await d.rentals.balance(v);
        return PAGE[kind](req, reply, f, e);
      }
    });
  }

  app.get('/', (req, reply) => reply.redirect(req.viewer ? '/rentals' : '/hosting', 303));
  // Addresses of the first version, and the "Host this" button of Campus Git.
  app.get<{ Querystring: { git_url?: string } }>('/deploy', (req, reply) => reply.redirect(`/hosting?git_url=${encodeURIComponent(String(req.query.git_url ?? '').slice(0, 500))}`, 303));
  app.get<{ Params: { slug: string } }>('/plans/:slug', async (req, reply) => {
    const p = await d.rentals.plan(req.params.slug).catch(() => undefined);
    return reply.redirect(p?.backend === 'linux-instances' ? `/linux?plan=${encodeURIComponent(p.slug)}` : `/hosting${p?.backend === 'hosting' ? `?plan=${encodeURIComponent(p.slug)}` : ''}`, 303);
  });

  app.get<{ Params: { name: string } }>('/v1/names/:name', async (req, reply) => {
    if (!req.viewer) throw new HttpProblem(401, 'unauthenticated', 'Please sign in');
    return reply.header('Cache-Control', 'no-store').send(await d.rentals.nameState(req.params.name.slice(0, 100), req.viewer.name));
  });

  // ------------------------------------------------------------------------------------------------------------------ report abuse
  app.get<{ Querystring: { target?: string } }>('/report', async (req, reply) => {
    const v = req.viewer;
    if (!v) return reply.redirect(`/login?return_to=${encodeURIComponent('/report')}`, 303);
    return send(reply, {
      title: 'Report abuse', viewer: v, body: `<div class="head"><div><h1 class="t">Report abuse</h1><p class="lead">Report a website, instance or game that harms others. Only the administrators see who reported it.</p></div></div>
      <form method="post" action="/report" class="form" style="max-width:640px">${csrf(v)}
        ${field({ target: String(req.query.target ?? '').slice(0, 500) }, 'target', 'Address or name', `required maxlength="500" placeholder="https://name.${esc(domain)}/page"`)}
        <label class="field">Category<select name="category">${ABUSE_CATEGORIES.map((c) => `<option value="${c}">${c[0]!.toUpperCase()}${c.slice(1)}</option>`).join('')}</select></label>
        ${area({}, 'detail', 'Details', 'rows="5" required minlength="10" maxlength="4000"')}
        <div class="acts"><button class="btn pri" type="submit">Send report</button></div></form>`,
    });
  });
  app.post('/report', async (req, reply) => {
    const v = checkCsrf(req);
    await d.rentals.admin.report(user(v), body(req));
    return reply.redirect('/rentals?notice=reported', 303);
  });
}
