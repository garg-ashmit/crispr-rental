import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';
import { type ListingVersion, parseListing } from '../rentals/listings.js';
import type { Rental } from '../rentals/service.js';
import { type PageDeps, type Viewer, back, bytes, checkCsrf, csrf, helpers, notice, requireViewer, send, siteUrl } from './common.js';
import { esc } from './layout.js';
import { type FormData, formOf, readForm } from './upload.js';

type Form = Record<string, unknown>;
const val = (f: Form, k: string) => esc(typeof f[k] === 'string' ? f[k] : '');
const row = (k: string, v: string) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : '');
const outside = (url: string) => `<a class="link ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(url.replace(/^https:\/\//, ''))}</a>`;

/** The two games of the club itself, on the game server. */
export interface OwnGame { id: string; title: string; description: string; players: string; how: string; poster: string }
export const OWN_GAMES: OwnGame[] = [
  { id: 'harbour-hunt', title: '(test) Harbour Hunt', players: '2 players', poster: '/assets/harbour-hunt.webp', description: 'A turn-based game of deduction for two players. Find the hidden fleet before your opponent finds yours.', how: 'Runs in the browser. Open the game, create a room and share the room code with the second player.' },
  { id: 'dots-and-boxes', title: '(test) Dots and Boxes', players: '2 to 4 players', poster: '/assets/dots-and-boxes.webp', description: 'Take turns drawing lines and complete as many boxes as possible.', how: 'Runs in the browser. Open the game and create a room.' },
];

const dialog = (id: string, title: string, by: string, poster: string, inner: string, own = '') => `<dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg"><button class="x" type="button" popovertarget="${id}" popovertargetaction="hide" aria-label="Close">✕</button>
  <div class="shot">${poster}</div><div class="bd"><div><h2 id="${id}-t">${title}</h2><div class="by">${by}</div></div>${inner}${own}</div></div></dialog>`;
const card = (id: string, title: string, by: string, poster: string) => `<button class="it" type="button" popovertarget="${id}"><div class="shot">${poster}</div><div><b>${title}</b><div class="by">${by}</div></div></button>`;

export function listingViews(d: PageDeps) {
  const { day, when } = helpers(d);
  const { rentals } = d;
  const picture = (v: ListingVersion) => (v.has_poster ? `<img src="/listings/${esc(v.id)}/poster" alt="" loading="lazy" width="960" height="540">` : '');

  /** Everything that was entered, for visitors and for moderators alike. */
  const details = (v: ListingVersion, o: { review?: boolean } = {}): string => {
    const url = `https://${v.label}`;
    const game = v.kind === 'game';
    const files = v.files.map((f) => `<div class="fl"><span>${esc(f.name)}<br><span class="by">${esc(bytes(f.bytes))}, scanned for viruses</span></span><a class="btn sm" href="/listings/files/${esc(f.id)}">Download</a></div>`).join('');
    return `<p style="white-space:pre-line">${esc(v.description)}</p>
      <dl class="inf">${row('Category', esc(v.category))}${row('Players', esc(v.players))}${row('Systems', esc(v.systems))}${row('Address', outside(url))}${row('Source code', v.source_url ? outside(v.source_url) : '')}${row(o.review ? 'Sent' : 'Published', day(o.review ? v.created_at : v.decided_at))}</dl>
      ${v.how_to_run ? `<div><h3>How to run</h3><p style="white-space:pre-line">${esc(v.how_to_run)}</p></div>` : ''}${files ? `<div><h3>Files</h3>${files}</div>` : ''}
      ${o.review ? '' : `<div class="acts"><a class="btn pri ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${game ? (v.files.length ? 'Open server page' : 'Play in browser') : 'Visit website'}</a></div>`}`;
  };

  const cards = async (kind: 'website' | 'game', v: Viewer | undefined): Promise<string> => {
    const list = await rentals.listings.published(kind);
    const staff = !!v && (v.roles.includes('moderator') || v.roles.includes('admin')) && (v.mfa || !d.adminRequireMfa);
    const own = kind === 'game' && d.gamesUrl ? OWN_GAMES : [];
    const all = [
      ...list.map((x) => {
        const id = `l-${x.id}`;
        const act = x.owner_sub === v?.sub ? `<a class="link" style="font-size:13px" href="/listings/${esc(x.rental_id)}">Edit this entry</a>` : `<a class="link" style="font-size:13px" href="/report?target=${encodeURIComponent(`https://${x.label}`)}">Report this entry</a>`;
        const down = staff && x.owner_sub !== v!.sub ? `<form method="post" action="/moderate/${esc(x.id)}/take-down" class="acts">${csrf(v!)}<label class="field" style="flex:1">Take this entry down<input name="reason" required minlength="5" maxlength="300" placeholder="Reason, shown to the author"></label><button class="btn sm bad" type="submit" style="align-self:flex-end">Take down</button></form>` : '';
        return card(id, esc(x.title), esc(x.maker), picture(x)) + dialog(id, esc(x.title), esc(x.maker), picture(x), details(x), act + down);
      }),
      ...own.map((g) => {
        const id = `l-${g.id}`;
        const img = `<img src="${g.poster}" alt="" loading="lazy" width="960" height="540">`;
        const by = 'Ashmit Garg (Claude)';
        return card(id, esc(g.title), by, img) + dialog(id, esc(g.title), by, img, `<p>${esc(g.description)}</p><dl class="inf">${row('Players', esc(g.players))}${row('Systems', 'Browser')}</dl><div><h3>How to run</h3><p>${esc(g.how)}</p></div><div class="acts"><a class="btn pri ext" href="${esc(`${d.gamesUrl}/games/${g.id}`)}" target="_blank" rel="noopener">Play in browser</a></div>`);
      }),
    ];
    return all.length ? `<div class="lst">${all.join('')}</div>` : `<p class="subl" style="margin:0">${kind === 'game' ? 'No games are listed yet.' : 'No websites are listed yet.'} Yours can be the first.</p>`;
  };

  const STATE: Record<ListingVersion['state'], [string, string]> = { draft: ['y', 'Files are being scanned'], review: ['y', 'In review'], published: ['g', 'Published'], refused: ['r', 'Refused'], replaced: ['off', ''] };
  /** The member's own services of this kind: what is listed, and what could be. */
  const mine = async (kind: 'website' | 'game', v: Viewer | undefined): Promise<string> => {
    if (!v) return '';
    const live = (await rentals.mine(v.sub)).filter((r) => r.kind === kind && rentals.isLive(r));
    if (!live.length) return '';
    const known = new Map((await rentals.listings.mine(v.sub)).map((x) => [x.rental_id, x]));
    return `<section class="blk"><h2 class="s">Your listings</h2><div class="list">${live.map((r) => {
      const x = known.get(r.id);
      const [tone, text] = x ? STATE[x.state] : ['off', 'Not listed'];
      return `<div class="act"><div class="what"><b>${esc(x?.title ?? r.label.split('.')[0])}</b><span class="dotc ${tone}">${text}</span>${x?.state === 'refused' ? `<span>${esc(x.reason)}</span>` : ''}</div><a class="btn sm" href="/listings/${esc(r.id)}">${x ? 'Edit' : 'List it'}</a></div>`;
    }).join('')}</div></section>`;
  };

  const input = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<input name="${k}" value="${val(f, k)}" autocomplete="off" ${attr}>${help ? `<small>${help}</small>` : ''}</label>`;
  const area = (f: Form, k: string, label: string, attr = '', help = '') => `<label class="field">${label}<textarea name="${k}" ${attr}>${val(f, k)}</textarea>${help ? `<small>${help}</small>` : ''}</label>`;
  /** The fields of an entry. Files come last on the page: everything before them is checked before they are stored. */
  const fields = async (kind: 'website' | 'game', f: Form, v: Viewer | undefined, had?: ListingVersion): Promise<string> => {
    const game = kind === 'game';
    return `<div class="pair">${input(f, 'l_title', 'Title', `maxlength="60" placeholder="${game ? 'Star Chaser' : 'My Project'}"`)}${game ? input(f, 'l_players', 'Number of players', 'maxlength="40" placeholder="2 to 16"') : input(f, 'l_cat', 'Category', 'maxlength="40" placeholder="Project, club, portfolio, tool"')}</div>
      ${area(f, 'l_desc', 'Description', 'rows="3" maxlength="400" placeholder="Describe what it does and who it is for."', 'Up to 400 characters')}
      ${game ? `<div class="pair">${input(f, 'l_systems', 'Supported systems', 'maxlength="60" placeholder="Windows, Linux, browser"')}${input(f, 'l_repo', 'Source code (optional)', 'maxlength="300" inputmode="url" placeholder="https://github.com/you/project"', 'Shown as a link in the details')}</div>${area(f, 'l_how', 'How to run the game', 'rows="3" maxlength="1500" placeholder="1. Download and extract the archive. 2. Start the program. 3. Enter the server address."', 'Shown next to the download')}`
        : input(f, 'l_repo', 'Source code (optional)', 'maxlength="300" inputmode="url" placeholder="https://github.com/you/project"', 'Shown as a link in the details')}
      <div class="pair"><label class="field">Poster image${had?.has_poster ? ' (leave empty to keep the present one)' : ''}<input type="file" name="l_poster" accept="image/png,image/jpeg,image/webp"><small>PNG, JPG or WebP, 16:9, up to 2 MB</small></label>
      ${game && rentals.listings.files ? `<label class="field">Game files (optional)${had?.files.length ? ', replaces the present ones' : ''}<input type="file" name="l_files" multiple accept=".zip"><small>Up to 4 ZIP archives, 200 MB in total. Files are scanned for viruses before publication.</small></label>` : ''}</div>
      ${v ? `<div class="addr">Author: <b data-maker>${esc(await rentals.listings.maker(v.sub))}</b><br>Taken from your Crispr One profile.</div>` : ''}
      <div class="acts"><button type="button" class="btn sm nojs-hide" data-preview="${kind}">Preview listing</button></div>
      <p class="fine">All entries are shown in the listing. A moderator reviews each listing before it is published.</p>
      ${dialog('lpv', '<span data-p="title"></span>', '<span data-p="maker"></span>', '<img data-p="poster" alt="" hidden>', `<div class="warnb">Preview of your listing. It is published after review.</div><p data-p="desc" style="white-space:pre-line"></p><dl class="inf" data-p="rows"></dl><div data-p="howbox" hidden><h3>How to run</h3><p data-p="how" style="white-space:pre-line"></p></div>`)}`;
  };

  const section = async (kind: 'website' | 'game', f: Form, v: Viewer | undefined): Promise<string> => {
    const game = kind === 'game';
    return `<section class="blk"><h2 class="s">Listing</h2><div class="panel"><div class="swl"><div><b>${game ? 'List this game on campus' : 'List this website on campus'}</b><p>${game ? 'Your game appears under Games on campus, where everyone can find it.' : 'Your website appears at the top of the Hosting page, where everyone can find it.'} The address works with or without a listing.</p></div><input type="checkbox" class="sw" role="switch" name="list" value="1" aria-label="List on campus"${f.list ? ' checked' : ''}></div>
      <div class="form if-listed">${await fields(kind, f, v)}</div></div></section>`;
  };
  return { cards, mine, section, fields, details, picture, STATE, when };
}

export function registerListings(app: FastifyInstance, d: PageDeps): void {
  const { rentals } = d;
  const view = listingViews(d);
  const isStaff = (v: Viewer | undefined) => !!v && (v.roles.includes('moderator') || v.roles.includes('admin')) && (v.mfa || !d.adminRequireMfa);
  const who = (v: Viewer | undefined) => (v ? { sub: v.sub, staff: isStaff(v) } : undefined);
  type P = { Params: { id: string } };

  app.get<P>('/listings/:id/poster', async (req, reply) => {
    const img = await rentals.listings.poster(req.params.id, who(req.viewer), (id) => rentals.get(id));
    if (!img) throw new HttpProblem(404, 'not_found', 'Not found');
    return reply.type('image/webp').header('Cache-Control', 'private, max-age=86400').send(img);
  });
  app.get<P>('/listings/files/:id', async (req, reply) => reply.header('Cache-Control', 'no-store').redirect(await rentals.listings.fileLink(req.params.id, who(requireViewer(req))!, (id) => rentals.get(id)), 303));

  const mineOnly = async (v: Viewer, id: string): Promise<Rental & { kind: 'website' | 'game' }> => {
    const r = await rentals.owned(v, id);
    if ((r.kind !== 'website' && r.kind !== 'game') || !rentals.isLive(r)) throw new HttpProblem(404, 'not_offered', 'This service cannot be listed');
    return r as Rental & { kind: 'website' | 'game' };
  };
  const edit = async (v: Viewer, id: string, reply: FastifyReply, req: FastifyRequest, f?: Form, p?: HttpProblem) => {
    const r = await mineOnly(v, id);
    const [last, ...older] = await rentals.listings.forRental(id);
    const form = f ?? (last ? { l_title: last.title, l_desc: last.description, l_cat: last.category, l_players: last.players, l_systems: last.systems, l_how: last.how_to_run, l_repo: last.source_url } : {});
    const [tone, text] = last ? view.STATE[last.state] : ['off', 'Not listed'];
    const page = r.kind === 'game' ? '/games' : '/hosting';
    return send(reply.status(p?.status ?? 200), {
      title: 'Listing', viewer: v, active: r.kind === 'game' ? 'games' : 'hosting', body: `<div class="head"><div>${back(page, r.kind === 'game' ? 'Game Lobbies' : 'Hosting')}<h1 class="t">Listing of ${esc(r.label.split('.')[0])}</h1><p class="lead">${esc(siteUrl(r))}</p></div><div class="state ${tone}">${text}</div></div>
      ${notice(req)}${p ? `<div class="err" role="alert"><b>${esc(p.title)}.</b> ${esc(p.detail ?? '')} Files must be selected again.</div>` : ''}
      ${last?.state === 'refused' ? `<div class="err"><b>Refused.</b> ${esc(last.reason)}</div>` : ''}${last && last.state !== 'published' && older.some((x) => x.state === 'published') ? '<div class="note">The published entry stays visible until the new version is approved.</div>' : ''}
      <form class="form" method="post" action="/listings/${esc(id)}" enctype="multipart/form-data" style="max-width:820px">${csrf(v)}${await view.fields(r.kind, form, v, last)}
        ${last?.files.length ? `<div><b style="font-size:14px">Present files</b>${last.files.map((x) => `<div class="fl"><span>${esc(x.name)}<br><span class="by">${esc(bytes(x.bytes))}, ${{ waiting: 'waiting for the scan', ok: 'scanned for viruses', infected: 'refused by the virus scan' }[x.state]}</span></span></div>`).join('')}<div class="checks"><label><input type="checkbox" name="l_dropfiles" value="1">Remove these files</label></div></div>` : ''}
        <div class="acts"><button class="btn pri" type="submit">Send for review</button></div></form>
      ${last ? `<form method="post" action="/listings/${esc(id)}/remove">${csrf(v)}<button class="btn sm bad" type="submit">Remove the listing</button></form>` : ''}`,
    });
  };
  app.get<P>('/listings/:id', async (req, reply) => (req.viewer ? edit(req.viewer, req.params.id, reply, req) : reply.redirect(`/login?return_to=${encodeURIComponent(`/listings/${req.params.id}`)}`, 303)));
  app.post<P>('/listings/:id', { bodyLimit: 220 * 1024 * 1024 }, async (req, reply) => {
    const v = requireViewer(req);
    let form: FormData | undefined;
    try {
      const r = await mineOnly(v, req.params.id);
      form = await readForm(req, rentals.listings, v.sub, async (x) => {
        checkCsrf(req, x.fields);
        parseListing(r.kind, x.fields);
        await rentals.listings.mayWrite(v.sub);
      });
      await rentals.listings.save(v.sub, r, parseListing(r.kind, form.fields), { poster: form.poster, files: form.files, dropFiles: form.fields.l_dropfiles === '1' });
      return await reply.redirect(`${r.kind === 'game' ? '/games' : '/hosting'}?notice=listing_sent`, 303);
    } catch (e) {
      if (form?.files.length) await rentals.listings.discard(form.files);
      if (!(e instanceof HttpProblem) || e.status === 404 || e.code === 'csrf') throw e;
      return edit(v, req.params.id, reply, req, (form ?? formOf(e))?.fields, e);
    }
  });
  app.post<P>('/listings/:id/remove', async (req, reply) => {
    const v = checkCsrf(req);
    const r = await rentals.owned(v, req.params.id);
    await rentals.listings.remove(v.sub, r.id);
    return reply.redirect(`${r.kind === 'game' ? '/games' : '/hosting'}?notice=listing_removed`, 303);
  });

  // ------------------------------------------------------------------------------------------------------------------ review
  const requireStaff = (req: FastifyRequest): Viewer => {
    const v = requireViewer(req);
    if (!v.roles.includes('moderator') && !v.roles.includes('admin')) throw new HttpProblem(403, 'forbidden', 'For moderators only');
    if (!isStaff(v)) throw new HttpProblem(403, 'second_factor_required', 'Second factor required', 'Sign in again with your second factor.');
    return v;
  };
  app.get('/moderate', async (req, reply) => {
    if (!req.viewer) return reply.redirect('/login?return_to=/moderate', 303);
    const v = requireStaff(req);
    const list = await rentals.listings.waitingFor(v.sub);
    return send(reply, {
      title: 'Listings to review', viewer: v, body: `<div class="head"><div><h1 class="t">Listings to review</h1><p class="lead">Open the website or game before you decide. Every decision is recorded, and the author sees the reason for a refusal.</p></div></div>${notice(req)}
      ${list.map((x) => `<section class="panel" id="v-${esc(x.id)}"><div class="order"><div class="stack dlg"><div><h2>${esc(x.title)}</h2><div class="by">${esc(x.maker)}, ${x.kind === 'game' ? 'game' : 'website'}</div></div>${view.details(x, { review: true })}</div>
        <div class="stack"><div class="shot">${view.picture(x)}</div><form method="post" action="/moderate/${esc(x.id)}/approve">${csrf(v)}<button class="btn pri" type="submit" style="width:100%">Publish</button></form>
        <form method="post" action="/moderate/${esc(x.id)}/refuse" class="stack">${csrf(v)}<label class="field">Reason for a refusal<textarea name="reason" rows="2" required minlength="5" maxlength="300"></textarea></label><button class="btn bad" type="submit">Refuse</button></form></div></div></section>`).join('') || '<div class="list"><div class="empty"><p>Nothing is waiting.</p></div></div>'}`,
    });
  });
  for (const [path, fn] of [['approve', (s: string, id: string) => rentals.listings.decide(s, id, true, '')], ['refuse', (s: string, id: string, r: unknown) => rentals.listings.decide(s, id, false, r)], ['take-down', (s: string, id: string, r: unknown) => rentals.listings.takeDown(s, id, r)]] as const) {
    app.post<P>(`/moderate/:id/${path}`, async (req, reply) => {
      const v = (checkCsrf(req), requireStaff(req));
      await fn(v.sub, req.params.id, (req.body as Form | undefined)?.reason);
      return reply.redirect('/moderate?notice=decided', 303);
    });
  }
}
