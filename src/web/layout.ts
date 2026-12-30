/**
 * The look of Crispr One (top bar, footer, colours). Server-rendered HTML, no client framework, works at phone width.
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
  /** Unread notices in Crispr One, when it answered. */
  unread?: number;
}

/** Top bar links; the first one is Crispr One itself. Set once at start (PORTAL_LINKS). */
let NAV: [string, string][] = [['Crispr One', '/']];
export function setLinks(links: [string, string][]): void {
  NAV = links;
}
let INBOX = '/inbox';
export function setInbox(url: string): void {
  INBOX = url;
}
const bell = (n: number | undefined) => `<a class="bell" href="${esc(INBOX)}" aria-label="Inbox${n ? `, ${n} unread` : ''}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7"/><path d="M10 20a2 2 0 0 0 4 0"/></svg>${n ? `<b>${n > 99 ? '99+' : n}</b>` : ''}</a>`;
const home = (path = '') => esc(NAV[0]![1].replace(/\/$/, '') + path);

const FONT = [400, 500, 600, 700, 800].map((w) => `@font-face{font-family:'Montserrat';font-style:normal;font-weight:${w};font-display:swap;src:url("/assets/montserrat.woff2") format('woff2');unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}`).join('\n');

const CSS = `${FONT}
body{margin:0;background:#FFFFFF;color:#2B2B2B;font-family:'Montserrat',Helvetica,Arial,sans-serif}
@keyframes pageIn{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:none}}
.pg{animation:pageIn 400ms cubic-bezier(.2,.7,.2,1) both}
@media (prefers-reduced-motion: reduce){.pg{animation-duration:160ms}}
a{color:#137A69}a:hover{color:#0F5F52}
.shell{min-height:100vh;display:flex;flex-direction:column}
.top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;column-gap:16px;min-height:64px;padding:0 40px;background:#FFFFFF;border-bottom:1px solid #E3E6E6}
.brand{display:flex;align-items:center;gap:12px;text-decoration:none}
.brand div{font-weight:700;font-size:18px;letter-spacing:.08em;color:#4A4A4A}
.nav{display:flex;flex-wrap:wrap;align-items:center;gap:0 24px;font-size:14px}
.nav a{display:flex;align-items:center;height:64px;box-sizing:border-box;border-top:3px solid transparent;border-bottom:3px solid transparent;color:#5B6363;font-weight:600;text-decoration:none}
.nav a.on{border-bottom-color:#1FAE98;color:#4A4A4A}
.sub{max-width:1280px;margin:0 auto;padding:0 40px;box-sizing:border-box}
.who{display:flex;align-items:center;gap:12px}
.bell{position:relative;display:flex;align-items:center;justify-content:center;width:36px;height:36px;color:#4A4A4A}.bell b{position:absolute;top:0;left:20px;font-size:11px;line-height:16px;min-width:16px;padding:0 4px;box-sizing:border-box;text-align:center;border-radius:999px;background:#137A69;color:#FFFFFF}
.avatar{width:36px;height:36px;border-radius:999px;background:#F6F8F8;border:1px solid #E3E6E6;box-sizing:border-box;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:12px;color:#4A4A4A}
.pill{font-size:12px;font-weight:600;padding:4px 12px;border-radius:999px;background:#C8EDE6;color:#0A4339;white-space:nowrap}
.linkbtn{font-family:inherit;font-size:12px;font-weight:600;color:#5B6363;background:none;border:0;cursor:pointer;text-decoration:underline;text-underline-offset:4px;padding:0 4px;min-height:36px}
main{width:100%;max-width:1280px;box-sizing:border-box;margin:0 auto;padding:48px 40px;display:flex;flex-direction:column;gap:32px;flex:1}
h1{margin:0;font-size:32px;line-height:40px;font-weight:700;color:#4A4A4A}
h2{margin:0;font-size:20px;line-height:28px;font-weight:700;color:#4A4A4A}
p.lead{margin:0;font-size:16px;line-height:26px;color:#5B6363}
.muted{color:#5B6363}.small{font-size:12px;line-height:18px}
.row{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}
.card{display:flex;flex-direction:column;gap:12px;padding:24px;background:#FFFFFF;border:1px solid #E3E6E6;border-radius:12px;box-sizing:border-box;min-width:0}
.side{flex:1 1 300px;box-sizing:border-box;display:flex;flex-direction:column;gap:16px;padding:24px;background:#F6F8F8;border:1px solid #E3E6E6;border-radius:12px}
.big{font-size:48px;font-weight:800;line-height:1;color:#4A4A4A}
.rule{display:flex;align-items:center}.rule i{width:8px;height:8px;border-radius:50%;background:#4A4A4A;flex:none}.rule b{flex:1;height:2px;background:#4A4A4A}
.tag{display:inline-block;font-size:12px;font-weight:600;padding:4px 12px;border-radius:999px;border:1px solid #E3E6E6;color:#5B6363;white-space:nowrap}
.st{display:inline-flex;align-items:center;gap:8px;font-size:12px;font-weight:700;padding:4px 12px;border-radius:999px;white-space:nowrap}
.st:before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.st-requested,.st-provisioning{background:#E4F0F8;color:#1F5F8A}
.st-active{background:#C8EDE6;color:#0A4339}
.st-expiring{background:#FCEFD9;color:#7A4B00}
.st-stopped{background:#ECF2F1;color:#4A4A4A}
.st-deleted{background:#FFFFFF;color:#5B6363;border:1px solid #E3E6E6}
.st-failed{background:#FBE3E1;color:#8A1F17}
.btn{font-family:inherit;font-size:14px;font-weight:700;border-radius:8px;padding:10px 20px;min-height:44px;border:1px solid transparent;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box}
.btn-primary{background:#1FAE98;color:#0D1B1D}.btn-primary:hover{background:#0F5F52;color:#FFFFFF}
.btn-dark{background:#137A69;color:#FFFFFF}.btn-dark:hover{background:#0F5F52}
.btn-ghost{background:#FFFFFF;color:#4A4A4A;border-color:#E3E6E6}.btn-ghost:hover{background:#F6F8F8}
.btn-danger{background:#FFFFFF;color:#8A1F17;border-color:#E9B8B3}.btn-danger:hover{background:#FBE3E1}
details>summary{cursor:pointer;font-size:14px;font-weight:600;color:#4A4A4A;min-height:36px;display:flex;align-items:center;gap:8px;list-style:none}
details>summary::-webkit-details-marker{display:none}
details>summary:before{content:"+";font-weight:700;color:#137A69;width:12px}details[open]>summary:before{content:"\\2212"}
details.danger>summary{color:#8A1F17}
details>*:not(summary){margin-top:12px}
pre.log{margin:0;padding:16px 20px;background:#0D1B1D;color:#ECF2F1;border-radius:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;overflow:auto;max-height:560px;white-space:pre-wrap;overflow-wrap:anywhere}
.tools{display:flex;flex-direction:column;gap:12px}
.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.check{flex-direction:row;align-items:center;gap:8px;font-weight:400}.check input{min-height:0;width:18px;height:18px;flex:none}
form.inline{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0}
fieldset{border:0;margin:0;padding:0;display:flex;flex-direction:column;gap:12px}legend{font-size:14px;font-weight:600;color:#4A4A4A;padding:0 0 12px}
label{display:flex;flex-direction:column;gap:6px;font-size:14px;font-weight:600;color:#4A4A4A}
input,select,textarea{font-family:inherit;font-size:14px;padding:10px 12px;border:1px solid #E3E6E6;border-radius:8px;background:#FFFFFF;color:#2B2B2B;min-height:44px;box-sizing:border-box;max-width:100%}
textarea{min-height:90px}
input:focus,select:focus,textarea:focus,.btn:focus-visible{outline:2px solid #3F8FC4;outline-offset:2px}
.notice{padding:16px 20px;border-radius:12px;border:1px solid #C8EDE6;background:#ECF2F1;font-size:14px;line-height:22px}
.notice.err{border-color:#E9B8B3;background:#FBE3E1;color:#8A1F17}
.notice.info{border-color:#BFDDF0;background:#E4F0F8;color:#1F5F8A}
.table{background:#FFFFFF;border:1px solid #E3E6E6;border-radius:12px;overflow-x:auto;font-variant-numeric:tabular-nums}
table{border-collapse:collapse;width:100%;min-width:720px;font-size:14px}
th{text-align:left;font-size:12px;font-weight:600;color:#5B6363;background:#F6F8F8;padding:12px 16px;border-bottom:1px solid #E3E6E6}
td{padding:14px 16px;border-bottom:1px solid #E3E6E6;vertical-align:top}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:#F6F8F8;border:1px solid #E3E6E6;border-radius:6px;padding:2px 6px;word-break:break-all}
dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 16px;margin:0;font-size:14px}dt{color:#5B6363;font-weight:600}dd{margin:0;min-width:0;overflow-wrap:anywhere}
footer{margin-top:48px;background-color:#0D1B1D;background-image:radial-gradient(#1F3A3E 1.2px,transparent 1.2px);background-size:28px 28px;color:#ECF2F1}
footer a{color:#ECF2F1;text-decoration:none}
@media (max-width:640px){.top,.sub{padding:0 16px}main{padding:32px 16px}.nav{gap:0 16px}.nav a{height:48px}h1{font-size:26px;line-height:34px}.big{font-size:40px}}
`;

export function initials(v: Viewer): string {
  const base = (v.name || v.email || v.sub || '?').trim();
  const parts = base.split(/[\s@._-]+/).filter(Boolean);
  return esc(((parts[0]?.[0] ?? '?') + (parts[1]?.[0] ?? '')).toUpperCase());
}

export function roleLabel(roles: string[]): string {
  for (const r of ['admin', 'moderator', 'teacher', 'student']) if (roles.includes(r)) return r[0]!.toUpperCase() + r.slice(1);
  return 'Member';
}

export function page(o: { title: string; viewer?: Viewer; body: string; active?: 'catalogue' | 'mine' | 'admin'; refresh?: number }): string {
  const v = o.viewer;
  const local = [
    ['catalogue', '/', 'Plans'],
    ...(v ? [['mine', '/rentals', 'My rentals']] : []),
    ...(v?.roles.includes('admin') ? [['admin', '/admin', 'Admin']] : []),
  ] as [string, string, string][];
  const who = v
    ? `<div class="who">${bell(v.unread)}<div class="avatar" aria-hidden="true">${initials(v)}</div><div class="pill">${esc(roleLabel(v.roles))}</div>
        <form method="post" action="/logout" style="margin:0"><input type="hidden" name="csrf" value="${esc(v.csrf)}"><button class="linkbtn" type="submit">Sign out</button></form></div>`
    : `<a class="btn btn-primary" href="/login" style="min-height:36px;padding:6px 16px">Sign in</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${o.refresh ? `<meta http-equiv="refresh" content="${o.refresh}">` : ''}<title>${esc(o.title)} · Rentals</title><link rel="icon" href="/assets/logo-on-light.png"><style>${CSS}</style></head>
<body><div class="shell">
<div class="top">
  <a class="brand" href="/"><img src="/assets/logo-on-light.png" alt="" style="width:17px;height:36px"><div>Rentals</div></a>
  <nav class="nav" aria-label="Services">${NAV.map(([n, h]) => `<a href="${esc(h)}" rel="noopener"${n === 'Rentals' ? ' class="on"' : ''}>${esc(n)}</a>`).join('')}</nav>
  ${who}
</div>
<div style="border-bottom:1px solid #E3E6E6;background:#F6F8F8"><nav class="nav sub" aria-label="Rentals">
  ${local.map(([k, h, n]) => `<a href="${h}"${o.active === k ? ' class="on"' : ''} style="height:48px">${n}</a>`).join('')}</nav></div>
<main class="pg">${o.body}</main>
<footer>
  <div style="width:100%;max-width:1280px;box-sizing:border-box;margin:0 auto;padding:48px 40px 32px;display:flex;flex-wrap:wrap;gap:40px;justify-content:space-between">
    <div style="flex:1 1 320px;max-width:420px;display:flex;flex-direction:column;gap:16px">
      <div style="display:flex;align-items:center;gap:12px"><img src="/assets/logo-on-dark.png" alt="" style="width:17px;height:36px"><div style="font-weight:700;font-size:18px;letter-spacing:.08em">Rentals</div></div>
      <p style="margin:0;font-size:14px;line-height:22px;color:#B7C7C5">Rent a website, a Linux machine or a game room with your tokens.</p>
    </div>
    <nav aria-label="Footer" style="display:flex;flex-wrap:wrap;gap:48px">
      <div style="display:flex;flex-direction:column;gap:12px;font-size:14px"><div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#B7C7C5">Rentals</div>
        <a href="/">Plans</a><a href="/rentals">My rentals</a><a href="/report">Report abuse</a></div>
      <div style="display:flex;flex-direction:column;gap:12px;font-size:14px"><div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#B7C7C5">Crispr One</div>
        <a href="${home('/')}">Home</a><a href="${home('/tokens')}">Tokens</a><a href="${home('/about#help')}">Get help</a></div>
    </nav>
  </div>
  <div style="border-top:1px solid #1F3A3E"><div style="width:100%;max-width:1280px;box-sizing:border-box;margin:0 auto;padding:16px 40px;display:flex;flex-wrap:wrap;gap:8px 24px;justify-content:space-between;font-size:12px;line-height:18px;color:#B7C7C5">
    <span>CRISPR · Central Research Initiative and Student Public Relations</span><span>Sign-in is checked on our servers, never in your browser.</span></div></div>
</footer></div></body></html>`;
}
