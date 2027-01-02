import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';
import { ABUSE_CATEGORIES } from '../rentals/admin.js';
import type { Kind, Plan } from '../rentals/service.js';
import { FILES_BYTES, POSTER_BYTES } from '../rentals/listings.js';
import type { BackendName } from '../config.js';
import type { Load } from '../rentals/places.js';
import { type PageDeps, type Viewer, body, checkCsrf, csrf, helpers, notice, planSize, planUse, plural, requireViewer, send, span, tokensPerWeek, user } from './common.js';
import { parseListing } from '../rentals/listings.js';
import { esc } from './layout.js';
import { listingViews } from './listings.js';
import { gameTabs } from './minecraft.js';
import { type FormData, formOf, readForm } from './upload.js';

type Form = Record<string, unknown>;
type OrderKind = Extract<Kind, 'website' | 'game' | 'linux'>;
const SAMPLE = 'my-project';
const PATH: Record<OrderKind, string> = { website: '/hosting', game: '/games', linux: '/linux' };

/** The three pages where something is ordered. An order that is refused comes back with everything that was typed. */
export function registerOrder(app: FastifyInstance, d: PageDeps): void {
  const { stubBanner, today, time, day } = helpers(d);
  const listed = listingViews(d);
  const domain = d.rentals.k.s.appsDomain;
  const val = (f: Form, k: string) => esc(typeof f[k] === 'string' ? f[k] : '');

  const field = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<input name="${k}" value="${val(f, k)}" autocomplete="off" ${attr}>${help ? `<small>${help}</small>` : ''}</label>`;
  const area = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<textarea name="${k}" autocomplete="off" spellcheck="false" ${attr}>${val(f, k)}</textarea>${help ? `<small>${help}</small>` : ''}</label>`;

  /** yes: order now. full: join the queue. The other two cannot be chosen, and say why. */
  type Gate = 'yes' | 'full' | 'busy' | 'hours';
  const WHY: Partial<Record<Gate, string>> = { busy: 'high server load', hours: 'weekly hours used' };
  const canChoose = (g: Gate | undefined) => g === 'yes' || g === 'full';
  type Gates = Map<string, Gate>;
  const gates = async (v: Viewer | undefined, plans: Plan[], load: Load): Promise<Gates> => new Map(await Promise.all(plans.map(async (p): Promise<[string, Gate]> => {
    const free = !p.display_tokens_per_period;
    if (free && p.weekly_hours && v && (await d.rentals.hours.freeLeft(d.rentals.k.pool, v.sub, p.weekly_hours)) <= 0) return [p.slug, 'hours'];
    return [p.slug, d.rentals.places.room(load, free)];
  })));
  const pick = (plans: Plan[], g: Gates, wanted: unknown) => (plans.find((p) => p.slug === wanted && canChoose(g.get(p.slug))) ?? plans.find((p) => canChoose(g.get(p.slug))) ?? plans[0])?.slug ?? '';

  const planList = (plans: Plan[], g: Gates, chosen: string) => `<section class="blk"><h2 class="s">Plan</h2><div class="plans" role="radiogroup" aria-label="Plan">${plans.map((p) => {
    const why = WHY[g.get(p.slug)!];
    const unit = p.backend === 'linux-instances' && p.weekly_hours ? `for ${p.weekly_hours} h` : 'per week';
    return `<label class="pl${why ? ' no' : ''}"><input type="radio" name="plan" id="p-${esc(p.slug)}" value="${esc(p.slug)}" required${p.slug === chosen ? ' checked' : ''}${why ? ' disabled' : ''}><b>${esc(p.name)}</b><span class="res">${esc(planSize(p))}</span><span class="for">${esc(planUse(p))}</span><span class="pr">${why ? `Unavailable<small>${why}</small>` : p.display_tokens_per_period ? `${plural(p.display_tokens_per_period, 'token')}<small>${unit}</small>` : 'Free'}</span></label>`;
  }).join('')}</div></section>`;

  /** One summary with its button per plan; the style sheet shows the one that is chosen, so it needs no script. */
  const summary = (plans: Plan[], rows: (p: Plan) => [string, string][], button: (p: Plan) => string, link: [string, string]) => `<aside class="sumw"><style>${plans.map((p) => `.oform:has(#p-${p.slug}:checked) .s-${p.slug}{display:flex}`).join('')}</style><div class="card sum">${plans.map((p) => `<div class="psum s-${esc(p.slug)}"><h2 class="s">${esc(p.name)} plan</h2><dl>${rows(p).map(([a, b]) => `<div><dt>${a}</dt><dd>${b}</dd></div>`).join('')}<div class="tot"><dt>Price</dt><dd>${p.display_tokens_per_period && p.backend === 'linux-instances' && p.weekly_hours ? `${plural(p.display_tokens_per_period, 'token')} (${p.weekly_hours} h)` : tokensPerWeek(p.display_tokens_per_period)}</dd></div></dl>${button(p)}</div>`).join('')}</div><a class="link ext" style="font-size:14px" href="${link[1]}">${link[0]}</a></aside>`;

  const TONE = { normal: 'g', busy: 'y', full: 'r' } as const;
  const state = (l: Load, words: Record<Load['state'], string>) => `<div class="state ${TONE[l.state]}">${words[l.state]}</div>`;
  const loadNote = (l: Load) => (l.state === 'full' ? '<div class="warnb">All places are currently in use. You may join the queue for any plan. Tokens are charged only when it is your turn and your service starts.</div>'
    : l.state === 'busy' ? '<div class="warnb">The server is under high load. Paid plans are temporarily unavailable, so no tokens are spent on reduced performance. Existing rentals continue to run.</div>' : '');

  /** What the button of a plan does right now. */
  const action = async (v: Viewer | undefined, backend: BackendName, path: string, text: string, g: Gates, load: Load): Promise<(p: Plan) => string> => {
    const mine = v ? (await d.rentals.places.entry(v.sub, backend)).find((e) => e.state === 'waiting' || e.state === 'offered') : undefined;
    const at = backend === 'linux-instances' ? await d.rentals.expectedAt(load.waiting) : undefined;
    return (p) => {
      const gate = g.get(p.slug);
      if (!v) return `<a class="btn pri" href="/login?return_to=${encodeURIComponent(path)}">Sign in to continue</a>`;
      if (gate === 'hours') return '<button class="btn" type="button" disabled>Weekly free hours used</button><p class="fine">New hours are available on Monday. You can also choose a paid plan.</p>';
      if (gate === 'busy') return '<button class="btn" type="button" disabled>Unavailable</button>';
      if (gate === 'yes') return `<button class="btn pri" type="submit">${text}</button>`;
      if (mine) return '<button class="btn" type="button" disabled>You are in the queue</button><p class="fine"><a class="link" href="/rentals">Go to My Rentals</a></p>';
      return `<button class="btn pri" type="submit" name="join" value="1">Join the queue</button><p class="fine">${backend === 'linux-instances' ? `${load.waiting ? `${load.waiting === 1 ? '1 person is' : `${load.waiting} people are`} ahead of you.` : 'Nobody is ahead of you.'}${at ? ` Estimated time: ${today(at) ? time(at) : `${day(at)}, ${time(at)}`}.` : ''} You then have 15 minutes to start.` : `Position ${load.waiting + 1}. No tokens are charged while you wait. Environment variables can be added when the service has started.`}</p>`;
    };
  };

  const keep = d.rentals.k.s.stoppedKeepDays;
  const sleep = (m: number) => (m % 60 ? plural(m, 'minute') : plural(m / 60, 'hour'));
  const pausedNote = async (v: Viewer | undefined, backend: string) => (await d.rentals.admin.controls()).filter((c) => c.paused && (c.scope === '*' || c.scope === backend))
    .map((c) => `<div class="warnb">New rentals are paused: ${esc(c.reason)}${v && c.allowed_subs.includes(v.sub) ? ' <b>You are on the list of people who may rent anyway.</b>' : ''}</div>`).join('');
  const refused = (p?: HttpProblem) => (p ? `<div class="err" role="alert" tabindex="-1" autofocus><b>${esc(p.title)}.</b> ${esc(p.detail ?? '')}</div>` : '');

  const hostingForm = async (v: Viewer | undefined, kind: 'website' | 'game', f: Form, load: Load): Promise<string> => {
    const game = kind === 'game';
    const plans = (await d.rentals.plans()).filter((p) => p.backend === 'hosting' && p.period === 'week' && (!game || p.display_tokens_per_period > 0));
    if (!plans.length) return '<div class="note">Hosting is not open yet.</div>';
    const g = await gates(v, plans, load);
    const chosen = pick(plans, g, f.plan);
    const button = await action(v, 'hosting', PATH[kind], game ? 'Deploy game server' : 'Deploy website', g, load);
    const image = f.src === 'image';
    return `<form class="oform" method="post" action="${PATH[kind]}" enctype="multipart/form-data">${v ? csrf(v) : ''}<input type="hidden" name="request_id" value="${randomUUID()}">
      ${loadNote(load)}${planList(plans, g, chosen)}
      <div class="order"><div style="min-width:0"><section class="blk"><h2 class="s">Source</h2><div class="form">
        <div class="seg" role="radiogroup" aria-label="Source"><label><input type="radio" name="src" id="src-git" value="git"${image ? '' : ' checked'}>Git repository</label><label><input type="radio" name="src" id="src-image" value="image"${image ? ' checked' : ''}>Docker image</label></div>
        <div class="form if-git">${field(f, 'git_url', 'Repository address', 'inputmode="url" maxlength="500" placeholder="https://github.com/you/project"', `The repository must be public. An existing Dockerfile is used. Otherwise Node.js, Python, Go, Java, PHP and static websites are detected automatically.${d.templateUrl ? ` <a href="${esc(d.templateUrl)}" rel="noopener">Start from a template</a>` : ''}`)}
          <div class="pair">${field(f, 'root_dir', 'Application folder (optional)', 'maxlength="200" placeholder="backend"')}${field(f, 'git_ref', 'Branch (optional)', 'maxlength="200" placeholder="main"')}</div>
          ${d.rentals.k.s.autoUpdate ? `<div class="panel upd"><div class="swl"><div><b>Update after every merge</b><p>New commits on this branch are deployed automatically. You can change this later in My Rentals.</p></div><input type="checkbox" class="sw" role="switch" name="auto" value="1" aria-label="Update after every merge"${f.csrf && !f.auto ? '' : ' checked'}></div></div>` : ''}</div>
        <div class="form if-image">${field(f, 'docker_image', 'Image address', 'maxlength="250" autocapitalize="none" placeholder="docker.io/name/app:1.0"', 'Public images up to 2 GB that run without administrator rights.')}${field(f, 'port', 'Application port', 'inputmode="numeric" maxlength="5" placeholder="8080"')}</div>
        ${area(f, 'env', 'Environment variables (optional)', 'rows="3" placeholder="API_URL=https://api.example.org"', 'One per line, NAME=value. Values are stored encrypted by the hosting platform and are never displayed again.')}</div></section>
      <section class="blk"><h2 class="s">Address</h2><div class="form">${field(f, 'app', game ? 'Server name' : 'Website name', `required minlength="3" maxlength="32" placeholder="my-project" autocapitalize="none" data-address="${esc(domain)}"`, '3 to 32 characters: lowercase letters, digits and hyphens.')}
        <div class="addr" id="addr" aria-live="polite">Your address: <b>https://${SAMPLE}.${esc(domain)}</b></div></div></section>${load.state === 'full' ? '' : await listed.section(kind, f, v)}</div>
      ${summary(plans, (p) => [['Term', p.display_tokens_per_period ? '1 week, renewable' : '7 days, renewable'], ...(d.siteSleepMinutes ? [['Inactive after', `${sleep(d.siteSleepMinutes)} without visitors`] as [string, string]] : []), [d.rentals.exports.on ? 'Backup' : 'Files kept', `${keep} days after the term`]], button,
    game ? ['How to publish a game', '/docs#games'] : ['Prepare your application for deployment', '/docs#dockerfile'])}</div></form>`;
  };

  const hosting = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    const load = await d.rentals.places.load('hosting', undefined, v?.sub);
    return send(reply.status(p?.status ?? 200), {
      title: 'Hosting', viewer: v, active: 'hosting', body: `<div class="head"><div><h1 class="t">Hosting</h1><p class="lead">Deploy a website or application from a Git repository or a Docker image. It receives its own address on the campus network.</p></div>${state(load, { normal: 'Capacity available', busy: 'High load', full: 'At capacity' })}</div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'hosting')}
      <section class="blk"><h2 class="s">Websites on campus</h2>${await listed.cards('website', v)}</section>${await listed.mine('website', v)}
      <h2 class="t" style="margin:0;font-size:26px;line-height:34px;color:#4A4A4A">Deploy a website</h2>${await hostingForm(v, 'website', f, load)}`,
    });
  };

  const games = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    const load = await d.rentals.places.load('hosting', undefined, v?.sub);
    return send(reply.status(p?.status ?? 200), {
      title: 'Game Lobbies', viewer: v, active: 'games', body: `<div class="head"><div><h1 class="t">Game Lobbies</h1><p class="lead">${d.minecraft ? 'Play games created by students, or join a server hosted by CRISPR.' : 'Play games created by students, or publish your own.'}</p></div>${gameTabs(d, 'student')}</div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'hosting')}
      <section class="blk"><h2 class="s">Games on campus</h2>${await listed.cards('game', v)}</section>${await listed.mine('game', v)}
      <div class="head"><h2 class="t" style="margin:0;font-size:26px;line-height:34px;color:#4A4A4A">Publish a game</h2><a class="link ext" href="/docs#games">How it works</a></div>${await hostingForm(v, 'game', f, load)}`,
    });
  };

  const linux = async (req: FastifyRequest, reply: FastifyReply, f: Form = {}, p?: HttpProblem) => {
    const v = req.viewer;
    const plans = (await d.rentals.plans()).filter((x) => x.backend === 'linux-instances' && x.period === 'week');
    const images = plans.length ? await d.rentals.images() : [];
    const mine = v ? await d.rentals.mine(v.sub) : [];
    const hasFree = mine.some((r) => r.kind === 'linux' && d.rentals.isLive(r) && r.period === 'week' && r.price_per_period === 0);
    const load = await d.rentals.places.load('linux-instances', undefined, v?.sub);
    const g = await gates(v, plans, load);
    const chosen = pick(plans, g, f.plan);
    const free = plans.filter((x) => !x.display_tokens_per_period);
    // A system that is too big for a plan is greyed out while that plan is chosen; the server refuses it in any case.
    const grey = plans.flatMap((x) => x.excluded_images.map((i) => `.oform:has(#p-${x.slug}:checked) [data-os="${i.replace(/[^a-z0-9.-]/g, '')}"]{opacity:.6;pointer-events:none}`)).join('');
    const button = await action(v, 'linux-instances', '/linux', 'Start instance', g, load);
    const left = load.total === undefined ? undefined : load.total - load.used;
    const words = left === undefined ? { normal: 'Capacity available', busy: 'High load', full: 'At capacity' }
      : { normal: `${left} of ${load.total} instances available`, busy: `High load, ${left} of ${load.total} instances available`, full: `All ${load.total} instances in use` };
    const weekly = free[0]?.weekly_hours;
    const hours = v && weekly ? await d.rentals.freeHours(v.sub, weekly) : undefined;
    const savedKey = v && !f.ssh_public_key ? await d.rentals.lastSshKey(v.sub) : undefined;
    const linuxForm: Form = savedKey ? { ...f, ssh_public_key: savedKey } : f;
    return send(reply.status(p?.status ?? 200), {
      title: 'Linux Playground', viewer: v, active: 'linux', body: `<div class="head"><div><h1 class="t">Linux Playground</h1><p class="lead">A personal Linux system with full administrator access, reachable over SSH.</p></div>${plans.length ? state(load, words) : ''}</div>
      ${notice(req)}${stubBanner()}${refused(p)}${await pausedNote(v, 'linux-instances')}
      ${hours !== undefined ? `<div class="free"><b>Free hours this week: ${hours ? span(hours) : '0'} of ${weekly} hours remaining</b><div class="bar" role="meter" aria-label="Free hours remaining" aria-valuemin="0" aria-valuemax="${weekly}" aria-valuenow="${Math.round(hours / 360) / 10}"><i style="width:${Math.round((hours / (weekly! * 3600)) * 100)}%"></i></div><p>Only running time is counted. Pause your instance when you are not using it. The allowance is renewed every Monday.</p></div>` : ''}${plans.length ? loadNote(load) : ''}
      ${plans.length ? `<form class="oform" method="post" action="/linux">${v ? csrf(v) : ''}<input type="hidden" name="request_id" value="${randomUUID()}">${planList(plans, g, chosen)}
      <div class="order"><div style="min-width:0"><section class="blk"><h2 class="s">Operating system</h2>${grey ? `<style>${grey}</style>` : ''}<div class="os" role="radiogroup" aria-label="Operating system">${images.map((i, n) => `<label data-os="${esc(i.id)}"><input type="radio" name="image" required value="${esc(i.id)}"${(f.image ?? images[0]!.id) === i.id || (!images.some((x) => x.id === f.image) && !n) ? ' checked' : ''}><span><b>${esc(i.name)}</b>${i.note ? `<small>${esc(i.note)}</small>` : ''}</span></label>`).join('') || '<p class="fine">No system can be chosen at the moment. Please try again later.</p>'}</div></section>
      <section class="blk"><h2 class="s">Access</h2>${area(linuxForm, 'ssh_public_key', 'SSH public key', 'rows="3" required placeholder="ssh-ed25519 AAAA..."', savedKey ? 'Filled from your last Linux instance. Edit anytime or <a class="link" href="/docs#ssh">create a new SSH key</a>.' : 'Paste the content of the file ending in .pub. <a class="link" href="/docs#ssh">Create an SSH key</a>')}</section></div>
      ${summary(plans, (x) => [['Running time', x.weekly_hours ? `${x.weekly_hours} hours${x.display_tokens_per_period ? ', to be used within 7 days' : ' per week'}` : 'Not limited'], ...(d.linuxSleepMinutes ? [['Automatic pause', `${sleep(d.linuxSleepMinutes)} without activity`] as [string, string]] : []), ['Files deleted', `${keep} days after the term`]],
    (x) => (hasFree && !x.display_tokens_per_period && g.get(x.slug) !== 'hours' ? '<button class="btn" type="button" disabled>Delete your free instance first</button><p class="fine">Only one free instance is allowed, including paused ones. <a class="link" href="/rentals">Go to My Rentals</a></p>' : button(x)),
    ['Get started with Linux Playground', '/docs#linux'])}</div></form>`
        : '<div class="note">The Linux Playground is not open yet.</div>'}`,
    });
  };

  const PAGE = { website: hosting, game: games, linux } as const;
  for (const kind of Object.keys(PATH) as OrderKind[]) {
    app.get<{ Querystring: { git_url?: string; plan?: string } }>(PATH[kind], (req, reply) => PAGE[kind](req, reply, { git_url: String(req.query.git_url ?? '').slice(0, 500), plan: req.query.plan }));
    app.post(PATH[kind], { bodyLimit: kind === 'linux' ? undefined : FILES_BYTES + POSTER_BYTES + 20 * 1024 * 1024 }, async (req, reply) => {
      const v = requireViewer(req);
      let form: FormData | undefined;
      let rental: { id: string; kind: string } | undefined;
      let to = '';
      try {
        // Everything is checked, and the service ordered, before the first game file is stored.
        form = await readForm(req, d.rentals.listings, v.sub, async ({ fields: f, poster }) => {
          checkCsrf(req, f);
          if (f.join) {
            await d.rentals.joinQueue(user(v), String(f.plan ?? ''), { ...f, kind });
            to = '/rentals?notice=queued';
            return;
          }
          if (kind !== 'linux' && f.list) {
            parseListing(kind, f);
            if (!poster) throw new HttpProblem(400, 'invalid_request', 'Please check the listing', 'A poster image is required.');
            await d.rentals.listings.mayWrite(v.sub);
          }
          const o = await d.rentals.rent(user(v), String(f.plan ?? ''), { ...f, kind }, String(f.request_id ?? ''));
          rental = o.rental;
          to = `/rentals?open=${o.rental.id}&notice=${o.envLost ? 'env_lost' : 'rented'}#r-${o.rental.id}`;
        });
        if (rental && kind !== 'linux' && form.fields.list) {
          await d.rentals.listings.save(v.sub, (await d.rentals.get(rental.id))!, parseListing(kind, form.fields), { poster: form.poster, files: form.files });
        }
        return await reply.redirect(to, 303);
      } catch (e) {
        if (form?.files.length) await d.rentals.listings.discard(form.files);
        if (rental) {
          // The service is ordered; only its entry in the list is missing.
          req.log.warn({ err: (e as Error).message, rental_id: rental.id }, 'listing not saved');
          return reply.redirect(`${PATH[kind]}?notice=listing_failed`, 303);
        }
        if (!(e instanceof HttpProblem) || e.code === 'csrf') throw e;
        v.balance = await d.rentals.balance(v);
        return PAGE[kind](req, reply, (form ?? formOf(e))?.fields ?? body(req), e);
      }
    });
  }

  app.get('/', (req, reply) => reply.redirect(req.viewer ? '/rentals' : '/hosting', 303));
  // Addresses of the first version.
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
