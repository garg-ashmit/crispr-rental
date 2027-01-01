import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The frame of every page: top bar, sections, phone menu, footer. Server-rendered HTML; the one small script only adds comfort.
 * Every interpolated value goes through esc().
 */
export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface Viewer {
  sub: string;
  name?: string | null;
  email?: string | null;
  roles: string[];
  csrf: string;
  /** Tokens, when the ledger answered. undefined for people outside the token system too. */
  balance?: number;
}

export const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets');
// The fingerprint in the address lets browsers keep a file for long and still get a new one at once.
const asset = (name: string) => `/assets/${name}?v=${createHash('sha256').update(readFileSync(join(ASSETS_DIR, name))).digest('hex').slice(0, 10)}`;
const CSS = asset('app.css');
const JS = asset('app.js');

let site: { home: string; createdBy?: string; repoUrl?: string } = { home: '/' };
/** Set once at start: Crispr One's address, the name in the footer, the public repository. */
export function setSite(s: typeof site): void {
  site = { ...s, home: s.home.replace(/\/$/, '') };
}
/** An address inside Crispr One, already escaped. */
export const one = (path = '/') => esc(site.home + path);
export const siteInfo = () => site;

export type Section = 'mine' | 'hosting' | 'linux' | 'games';
const SECTIONS: { id: Section; href: string; name: string; short: string; icon: string }[] = [
  { id: 'mine', href: '/rentals', name: 'My Rentals', short: 'Rentals', icon: '<path d="M5 6h14M5 12h14M5 18h9"/>' },
  { id: 'hosting', href: '/hosting', name: 'Hosting', short: 'Hosting', icon: '<path d="M4 4h16v7H4zM4 13h16v7H4zM8 7.5h3"/>' },
  { id: 'linux', href: '/linux', name: 'Linux Playground', short: 'Linux', icon: '<path d="M4 5h16v14H4zM8 10l3 2-3 2M13 15h3"/>' },
  { id: 'games', href: '/games', name: 'Game Lobbies', short: 'Games', icon: '<path d="M7 8h10a4 4 0 0 1 4 4v3a2 2 0 0 1-4 1l-1-1H8l-1 1a2 2 0 0 1-4-1v-3a4 4 0 0 1 4-4zM8 11v2M7 12h2"/>' },
];

export function initials(v: Viewer): string {
  const base = (v.name || v.email || v.sub || '?').trim();
  const parts = base.split(/[\s@._-]+/).filter(Boolean);
  return esc(((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase());
}

const signOut = (v: Viewer) => `<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(v.csrf)}"><button type="submit">Sign out</button></form>`;

export function page(o: { title: string; viewer?: Viewer; body: string; active?: Section | 'docs' | 'admin'; refresh?: number; /** Without the script the page is loaded again now and then. */ still?: boolean }): string {
  const v = o.viewer;
  const admin = !!v?.roles.includes('admin');
  const staff = admin || !!v?.roles.includes('moderator');
  const on = (id: string) => (o.active === id ? ' class="on" aria-current="page"' : '');
  const list = SECTIONS.map((s) => `<a href="${s.href}">${s.name}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${o.refresh ? `<noscript><meta http-equiv="refresh" content="${o.refresh}"></noscript>` : o.still ? '<noscript><meta http-equiv="refresh" content="20"></noscript>' : ''}<title>${esc(o.title)} · Rentals</title><link rel="icon" href="/assets/logo-on-light.png"><link rel="stylesheet" href="${CSS}"><script type="module" src="${JS}"></script></head>
<body><div class="shell">
<header class="tb"><div class="tb-in"><a class="mbtn" href="#menu" aria-label="Open the menu"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg></a>
<a class="brand" href="/"><img src="/assets/logo-on-light.png" alt="">Rentals</a>
<nav aria-label="Main"><a class="out" href="${one()}">Crispr One</a><a href="/docs"${on('docs')}>Docs</a><a href="${one('/help')}">Help</a>${staff ? '<a href="/moderate">Review</a>' : ''}${admin ? `<a href="/admin"${on('admin')}>Admin</a>` : ''}</nav>
<div class="tb-r">${v ? `${v.balance === undefined ? '' : `<a class="coin" href="${one('/tokens')}">${esc(v.balance)} ${v.balance === 1 ? 'token' : 'tokens'}</a>`}<button class="me" type="button" popovertarget="me" aria-label="Your account"><span>${initials(v)}</span></button>
<div class="umenu" id="me" popover><p><b>${esc(v.name || 'Signed in')}</b>${esc(v.email ?? '')}</p><a href="${one('/account')}">Account</a>${signOut(v)}</div>` : '<a class="btn pri sm" href="/login">Sign in</a>'}</div></div></header>
<nav class="secs" aria-label="Sections"><div>${SECTIONS.map((s) => `<a href="${s.href}"${on(s.id)}>${s.name}</a>`).join('')}</div></nav>
<div class="drawer" id="menu"><a class="ov" href="#" aria-label="Close the menu"></a><div class="sheet"><a class="close" href="#" aria-label="Close the menu">✕</a><h3>Rentals</h3>${list}<h3>More</h3><a href="${one()}">Crispr One</a><a href="/docs">Documentation</a><a href="${one('/help')}">Help</a>${staff ? '<a href="/moderate">Review</a>' : ''}${admin ? '<a href="/admin">Admin</a>' : ''}${v ? signOut(v) : '<a href="/login">Sign in</a>'}</div></div>
<main class="main"><div class="page pg">${o.body}</div></main>
<nav class="bb" aria-label="Sections">${SECTIONS.map((s) => `<a href="${s.href}"${on(s.id)}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${s.icon}</svg>${s.short}</a>`).join('')}</nav>
<footer class="ft"><div class="ft-in"><div class="col" style="max-width:380px"><div class="brand" style="color:#ECF2F1"><img src="/assets/logo-on-dark.png" alt="">Rentals</div><p style="margin:0;font-size:14px;line-height:22px;color:#B7C7C5">Hosting, Linux systems and game servers for students of IIIT Nagpur.</p>${site.createdBy ? `<span style="font-size:13px;color:#B7C7C5">Created by ${esc(site.createdBy)}</span>` : ''}</div>
<div style="display:flex;flex-wrap:wrap;gap:28px 48px"><div class="col"><h4>Services</h4>${list}</div><div class="col"><h4>Support</h4><a href="/docs">Documentation</a><a href="${one('/help')}">Get help</a><a href="/report">Report abuse</a>${site.repoUrl ? `<a href="${esc(site.repoUrl)}" rel="noopener">★ Star the repository</a>` : ''}</div></div></div>
<div class="base"><div><span>CRISPR · Central Research Initiative and Student Public Relations</span><span>Sign-in is checked on our servers, never in your browser.</span></div></div></footer></div></body></html>`;
}
