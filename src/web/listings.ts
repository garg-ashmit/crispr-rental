import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { HttpProblem } from '../problem.js';
import { ALLOWED_EXTENSIONS, FILES_BYTES, FILES_MB, MAX_FILES, POSTER_BYTES, type ListingVersion, parseListing } from '../rentals/listings.js';
import type { Rental } from '../rentals/service.js';
import { type PageDeps, type Viewer, back, bytes, checkCsrf, csrf, helpers, notice, requireViewer, send, siteUrl } from './common.js';
import { esc } from './layout.js';
import { type FormData, formOf, readForm } from './upload.js';

type Form = Record<string, unknown>;
const val = (f: Form, k: string) => esc(typeof f[k] === 'string' ? f[k] : '');
const row = (k: string, v: string) => (v ? `<div><dt>${k}</dt><dd>${v}</dd></div>` : '');
const hostOf = (url: string) => { try { return new URL(url).hostname; } catch { return url.replace(/^https:\/\//, ''); } };
const outside = (url: string, markExternal = false) => `<a class="link ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(markExternal ? hostOf(url) : url.replace(/^https:\/\//, ''))}</a>${markExternal ? ' <span class="ext-mark">external</span>' : ''}`;
const UPLOAD_BODY_LIMIT = FILES_BYTES + POSTER_BYTES + 20 * 1024 * 1024;
const SAFETY_NOTE = 'Made by a student, not by CRISPR. Checked for known viruses only.';

/** The two games of the club itself, on the game server. */
export interface OwnGame { id: string; title: string; description: string; players: string; how: string; poster: string }
export const OWN_GAMES: OwnGame[] = [
  { id: 'harbour-hunt', title: '(test) Harbour Hunt', players: '2 players', poster: '/assets/harbour-hunt.webp', description: 'A turn-based game of deduction for two players. Find the hidden fleet before your opponent finds yours.', how: 'Runs in the browser. Open the game, create a room and share the room code with the second player.' },
  { id: 'dots-and-boxes', title: '(test) Dots and Boxes', players: '2 to 4 players', poster: '/assets/dots-and-boxes.webp', description: 'Take turns drawing lines and complete as many boxes as possible.', how: 'Runs in the browser. Open the game and create a room.' },
];

const dialog = (id: string, title: string, by: string, poster: string, inner: string, own = '') => `<dialog id="${id}" popover aria-labelledby="${id}-t"><div class="dlg"><button class="x" type="button" popovertarget="${id}" popovertargetaction="hide" aria-label="Close">✕</button>
  <div class="shot">${poster}</div><div class="bd"><div><h2 id="${id}-t">${title}</h2><div class="by">${by}</div></div>${inner}${own}</div></div></dialog>`;
const card = (id: string, title: string, by: string, poster: string, badge = '') => `<button class="it" type="button" popovertarget="${id}"><div class="shot">${poster}</div><div><b>${title}</b><div class="by">${by}${badge}</div></div></button>`;

export function listingViews(d: PageDeps) {
  const { day, when } = helpers(d);
  const { rentals } = d;
  const picture = (v: ListingVersion) => (v.has_poster ? `<img src="/listings/${esc(v.id)}/poster" alt="" loading="lazy" width="960" height="540">` : '');

  /** Everything that was entered, for visitors and for moderators alike. */
  const details = (v: ListingVersion, o: { review?: boolean } = {}): string => {
    const rentalUrl = `https://${v.label}`;
    const siteHref = v.external_url || rentalUrl;
    const isExternal = !!v.external_url;
    const game = v.kind === 'game';
    const okFiles = v.files.filter((f) => f.state === 'ok');
    const files = v.files.map((f) => {
      const scanText = f.state === 'ok'
        ? (f.scanned_at ? `checked for viruses on ${day(new Date(f.scanned_at))}` : 'scanned for viruses')
        : f.state === 'waiting' ? 'waiting for the virus scan' : 'refused by the virus scan';
      return `<div class="fl"><span>${esc(f.name)}<br><span class="by">${esc(bytes(f.bytes))}, ${esc(scanText)}</span></span>${f.state === 'ok' ? `<a class="btn sm" href="/listings/files/${esc(f.id)}">Download</a>` : ''}</div>`;
    }).join('');
    const primaryBtn = o.review ? ''
      : game && okFiles.length
        ? `<div class="acts"><a class="btn pri" href="/listings/files/${esc(okFiles[0]!.id)}">Download game</a></div><p class="fine">${esc(bytes(okFiles[0]!.bytes))}${okFiles[0]!.scanned_at ? `, checked for viruses on ${esc(day(new Date(okFiles[0]!.scanned_at)))}` : ', scanned for viruses'}</p><p class="fine">${SAFETY_NOTE}</p>`
        : `<div class="acts"><a class="btn pri ext" href="${esc(siteHref)}" target="_blank" rel="noopener noreferrer${isExternal ? ' nofollow' : ''}">${game ? 'Play in browser' : 'Visit site'}</a></div>${game && v.files.length ? `<p class="fine">${SAFETY_NOTE}</p>` : ''}`;
    return `<p style="white-space:pre-line">${esc(v.description)}</p>
      <dl class="inf">${row('Category', esc(v.category))}${row('Players', esc(v.players))}${row('Systems', esc(v.systems))}${row('Address', outside(siteHref, isExternal))}${row('Server address', v.server_address ? `<code>${esc(v.server_address)}</code>` : '')}${row('Source code', v.source_url ? outside(v.source_url) : '')}${row(o.review ? 'Sent' : 'Published', day(o.review ? v.created_at : v.decided_at))}</dl>
      ${v.how_to_run ? `<div><h3>How to run</h3><p style="white-space:pre-line">${esc(v.how_to_run)}</p></div>` : ''}${files ? `<div><h3>Files</h3>${files}</div>` : ''}
      ${primaryBtn}`;
  };

  const cards = async (kind: 'website' | 'game', v: Viewer | undefined): Promise<string> => {
    const list = await rentals.listings.published(kind);
    const staff = !!v && (v.roles.includes('moderator') || v.roles.includes('admin')) && (v.mfa || !d.adminRequireMfa);
    const own = kind === 'game' && d.gamesUrl ? OWN_GAMES : [];
    const all = [
      ...list.map((x) => {
        const id = `l-${x.id}`;
        const act = x.owner_sub === v?.sub ? `<a class="link" style="font-size:13px" href="/listings/${esc(x.rental_id)}">Edit this entry</a>` : `<a class="link" style="font-size:13px" href="/report?target=${encodeURIComponent(x.external_url || `https://${x.label}`)}">Report this entry</a>`;
        const down = staff && x.owner_sub !== v!.sub ? `<form method="post" action="/moderate/${esc(x.id)}/take-down" class="acts">${csrf(v!)}<label class="field" style="flex:1">Take this entry down<input name="reason" required minlength="5" maxlength="300" placeholder="Reason, shown to the author"></label><button class="btn sm bad" type="submit" style="align-self:flex-end">Take down</button></form>` : '';
        const badge = x.external_url ? ` · ${esc(hostOf(x.external_url))} <span class="ext-mark">external</span>` : '';
        return card(id, esc(x.title), esc(x.maker), picture(x), badge) + dialog(id, esc(x.title), esc(x.maker), picture(x), details(x), act + down);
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

  const STATE: Record<ListingVersion['state'], [string, string]> = { draft: ['y', 'Files are being scanned'], review: ['y', 'Files are being scanned'], published: ['g', 'Published'], refused: ['r', 'Not listed'], replaced: ['off', ''] };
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
  const ring = (done = false) => `<div class="dz-ring" data-dz-ring data-state="${done ? 'done' : 'idle'}" aria-label="Upload status"><svg viewBox="0 0 44 44" aria-hidden="true"><circle class="bg" cx="22" cy="22" r="18"/><circle class="fg" cx="22" cy="22" r="18" style="${done ? 'stroke-dashoffset:0' : ''}"/></svg><span class="dz-pct" data-dz-pct>${done ? '100%' : '0%'}</span><span class="dz-tick" aria-hidden="true">✓</span></div>`;
  /** The fields of an entry. Poster dropbox first, type switch directly below it, then URL box or file dropbox. Files stay in DOM so everything before them validates first. */
  const fields = async (defaultKind: 'website' | 'game', f: Form, v: Viewer | undefined, had?: ListingVersion): Promise<string> => {
    const kind: 'website' | 'game' = f.l_kind === 'game' ? 'game' : f.l_kind === 'website' ? 'website' : defaultKind;
    const game = kind === 'game';
    const exts = ALLOWED_EXTENSIONS.join(', ');
    const posterKeep = had?.has_poster ? 'Current poster kept — select a new file to replace' : 'No file selected';
    const filesDrop = rentals.listings.files
      ? `<div class="dropzone" data-drop="files"><input class="dz-input" type="file" name="l_files" multiple accept="${ALLOWED_EXTENSIONS.join(',')}"><div class="dz-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg></div><div class="dz-body"><div class="dz-title">Drop game or app files here</div><div class="dz-meta">Up to ${MAX_FILES} files (${esc(exts)}) · ${FILES_MB} MB in total</div><div class="dz-file" data-dz-name>${had?.files.length ? `${had.files.length} current file${had.files.length === 1 ? '' : 's'} kept — select new files to replace after scan` : 'No files selected'}</div></div><button type="button" class="btn sm dz-btn nojs-hide" data-dz-pick>Select files</button>${ring(!!had?.files.length)}</div>`
      : `<div class="dropzone dz-off"><div class="dz-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg></div><div class="dz-body"><div class="dz-title">Game or app file upload</div><div class="dz-meta">File uploads are not enabled on this server yet (needs storage and virus scanner).</div></div>${ring(false)}</div>`;
    return `<div class="lform form">
      <div class="field">
        <span class="field-lbl">Poster image</span>
        <div class="dropzone" data-drop="poster">
          <input class="dz-input" type="file" name="l_poster" accept="image/png,image/jpeg,image/webp">
          <div class="dz-thumb" data-dz-thumb${had?.has_poster ? '' : ' hidden'}>${had?.has_poster ? `<img src="/listings/${esc(had.id)}/poster" alt="Poster preview">` : '<img alt="Poster preview">'}</div>
          <div class="dz-icon" data-dz-icon${had?.has_poster ? ' hidden' : ''} aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/></svg></div>
          <div class="dz-body">
            <div class="dz-title">Drop poster here</div>
            <div class="dz-meta">PNG, JPG or WebP only · 16:9 crop · up to 2 MB</div>
            <div class="dz-file" data-dz-name>${posterKeep}</div>
          </div>
          <button type="button" class="btn sm dz-btn nojs-hide" data-dz-pick>Select file</button>
          ${ring(!!had?.has_poster)}
        </div>
      </div>
      <div class="field">
        <span class="field-lbl">What are you listing?</span>
        <div class="seg" role="radiogroup" aria-label="What are you listing?">
          <label><input type="radio" name="l_kind" id="lk-website" value="website"${game ? '' : ' checked'}>Website or web game</label>
          <label><input type="radio" name="l_kind" id="lk-game" value="game"${game ? ' checked' : ''}>Downloadable game or app</label>
        </div>
      </div>
      <div class="if-website form">
        ${input(f, 'l_ext_url', 'Website or web game address (optional)', 'maxlength="300" inputmode="url" placeholder="https://example.org/project"', 'HTTPS only. Leave empty to link to your rental address. No IP addresses or platform links except student sites.')}
      </div>
      <div class="if-game form">
        <span class="field-lbl">Upload application or game files</span>
        ${filesDrop}
      </div>
      <div class="pair">${input(f, 'l_title', 'Title', `maxlength="60" placeholder="${game ? 'Star Chaser' : 'My Project'}"`)}
        <div class="if-website">${input(f, 'l_cat', 'Category', 'maxlength="40" placeholder="Project, club, portfolio, tool"')}</div>
        <div class="if-game">${input(f, 'l_players', 'Number of players', 'maxlength="40" placeholder="2 to 16"')}</div>
      </div>
      ${area(f, 'l_desc', 'Description', 'rows="3" maxlength="400" placeholder="Describe what it does and who it is for."', 'Up to 400 characters')}
      <div class="if-game form">
        <div class="pair">${input(f, 'l_systems', 'Supported systems', 'maxlength="60" placeholder="Windows, Linux, Android"')}${input(f, 'l_server', 'Server address (optional)', 'maxlength="200" placeholder="game.example.org:25565"', 'Optional multiplayer server address')}</div>
        ${area(f, 'l_how', 'How to run the game', 'rows="3" maxlength="1500" placeholder="1. Download and extract the archive. 2. Start the program. 3. Enter the server address."', 'Required. Shown next to the download.')}
      </div>
      ${input(f, 'l_repo', 'Source code (optional)', 'maxlength="300" inputmode="url" placeholder="https://github.com/you/project"', 'Shown as a link in the details')}
      ${v ? `<div class="addr">Author: <b data-maker>${esc(await rentals.listings.maker(v.sub))}</b><br>Taken from your Crispr One profile.</div>` : ''}
      <div class="acts"><button type="button" class="btn sm nojs-hide" data-preview="${kind}">Preview listing</button></div>
      <p class="fine">All entries are shown in the listing. The listing is visible at once; game files are scanned for viruses first. ${SAFETY_NOTE}</p>
      <dialog id="crop-dlg" class="crop-dlg" aria-labelledby="crop-t"><div class="crop-wrap">
        <div class="crop-head"><h2 id="crop-t">Adjust poster (16:9)</h2><button class="x" type="button" data-crop-cancel aria-label="Close">✕</button></div>
        <p class="fine" style="margin:0">Drag the image to position it and use the slider to zoom.</p>
        <div class="crop-stage" data-crop-stage><img data-crop-img alt="Crop preview" draggable="false"><div class="crop-grid" aria-hidden="true"></div></div>
        <label class="crop-zoom"><span>Zoom</span><input type="range" min="1" max="3" step="0.01" value="1" data-crop-zoom><span data-crop-zoom-v>1.0×</span></label>
        <div class="acts" style="justify-content:flex-end"><button type="button" class="btn sm" data-crop-reset>Reset</button><button type="button" class="btn sm" data-crop-cancel>Cancel</button><button type="button" class="btn pri sm" data-crop-apply>Use this crop</button></div>
      </div></dialog>
      ${dialog('lpv', '<span data-p="title"></span>', '<span data-p="maker"></span>', '<img data-p="poster" alt="" hidden>', `<div class="warnb">Preview of your listing. This is how others will see it.</div><p data-p="desc" style="white-space:pre-line"></p><dl class="inf" data-p="rows"></dl><div data-p="howbox" hidden><h3>How to run</h3><p data-p="how" style="white-space:pre-line"></p></div>`)}
    </div>`;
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
  app.get<P>('/listings/files/:id', async (req, reply) => reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').redirect(await rentals.listings.fileLink(req.params.id, who(requireViewer(req))!, (id) => rentals.get(id)), 303));

  const mineOnly = async (v: Viewer, id: string): Promise<Rental & { kind: 'website' | 'game' }> => {
    const r = await rentals.owned(v, id);
    if ((r.kind !== 'website' && r.kind !== 'game') || !rentals.isLive(r)) throw new HttpProblem(404, 'not_offered', 'This service cannot be listed');
    return r as Rental & { kind: 'website' | 'game' };
  };
  const edit = async (v: Viewer, id: string, reply: FastifyReply, req: FastifyRequest, f?: Form, p?: HttpProblem) => {
    const r = await mineOnly(v, id);
    const [last, ...older] = await rentals.listings.forRental(id);
    const form = f ?? (last ? { l_kind: last.kind, l_title: last.title, l_desc: last.description, l_cat: last.category, l_players: last.players, l_systems: last.systems, l_how: last.how_to_run, l_repo: last.source_url, l_ext_url: last.external_url, l_server: last.server_address } : { l_kind: r.kind });
    const [tone, text] = last ? view.STATE[last.state] : ['off', 'Not listed'];
    const shownKind = last?.kind ?? r.kind;
    const page = shownKind === 'game' ? '/games' : '/hosting';
    return send(reply.status(p?.status ?? 200), {
      title: 'Listing', viewer: v, active: shownKind === 'game' ? 'games' : 'hosting', body: `<div class="head"><div>${back(page, shownKind === 'game' ? 'Game Lobbies' : 'Hosting')}<h1 class="t">Listing of ${esc(r.label.split('.')[0])}</h1><p class="lead">${esc(siteUrl(r))}</p></div><div class="state ${tone}">${text}</div></div>
      ${notice(req)}${p ? `<div class="err" role="alert"><b>${esc(p.title)}.</b> ${esc(p.detail ?? '')} Files must be selected again.</div>` : ''}
      ${last?.state === 'refused' ? `<div class="err"><b>Not listed.</b> ${esc(last.reason)}</div>` : ''}${last && last.state !== 'published' && older.some((x) => x.state === 'published') ? '<div class="note">The present entry stays visible until the new files are scanned.</div>' : ''}
      <form class="form" method="post" action="/listings/${esc(id)}" enctype="multipart/form-data" style="max-width:820px">${csrf(v)}${await view.fields(shownKind, form, v, last)}
        ${last?.files.length ? `<div><b style="font-size:14px">Present files</b>${last.files.map((x) => `<div class="fl"><span>${esc(x.name)}<br><span class="by">${esc(bytes(x.bytes))}, ${{ waiting: 'waiting for the scan', ok: x.scanned_at ? `checked for viruses on ${esc(helpers(d).day(new Date(x.scanned_at)))}` : 'scanned for viruses', infected: 'refused by the virus scan' }[x.state]}</span></span></div>`).join('')}<div class="checks"><label><input type="checkbox" name="l_dropfiles" value="1">Remove these files</label></div></div>` : ''}
        <div class="acts"><button class="btn pri" type="submit">Publish</button></div></form>
      ${last ? `<form method="post" action="/listings/${esc(id)}/remove">${csrf(v)}<button class="btn sm bad" type="submit">Remove the listing</button></form>` : ''}`,
    });
  };
  app.get<P>('/listings/:id', async (req, reply) => (req.viewer ? edit(req.viewer, req.params.id, reply, req) : reply.redirect(`/login?return_to=${encodeURIComponent(`/listings/${req.params.id}`)}`, 303)));
  app.post<P>('/listings/:id', { bodyLimit: UPLOAD_BODY_LIMIT }, async (req, reply) => {
    const v = requireViewer(req);
    let form: FormData | undefined;
    try {
      const r = await mineOnly(v, req.params.id);
      form = await readForm(req, rentals.listings, v.sub, async (x) => {
        checkCsrf(req, x.fields);
        parseListing(r.kind, x.fields, rentals.listings.urlOptions);
        await rentals.listings.mayWrite(v.sub);
      });
      const parsed = parseListing(r.kind, form.fields, rentals.listings.urlOptions);
      await rentals.listings.save(v.sub, r, parsed, { poster: form.poster, files: form.files, dropFiles: form.fields.l_dropfiles === '1' });
      return await reply.redirect(`${parsed.kind === 'game' ? '/games' : '/hosting'}?notice=listing_sent`, 303);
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

  // ------------------------------------------------------------------------------------------------------------------ moderators
  /** The list of everything stands in the moderator portal; this address stays for people who type it. */
  const requireStaff = (req: FastifyRequest): Viewer => {
    const v = requireViewer(req);
    if (!v.roles.includes('moderator') && !v.roles.includes('admin')) throw new HttpProblem(403, 'forbidden', 'For moderators only');
    if (!isStaff(v)) throw new HttpProblem(403, 'second_factor_required', 'Second factor required', 'Sign in again with your second factor.');
    return v;
  };
  app.post<P>('/moderate/:id/take-down', async (req, reply) => {
    const v = (checkCsrf(req), requireStaff(req));
    await rentals.listings.takeDown(v.sub, req.params.id, (req.body as Form | undefined)?.reason);
    return reply.redirect('/hosting?notice=decided', 303);
  });
}
