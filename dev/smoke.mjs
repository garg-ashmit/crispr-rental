// End-to-end check of a running copy on http://localhost:18400 of "npm run demo" (stand-in login, simulated ledger and platforms).
//   node dev/smoke.mjs        Writes the session cookies to $COOKIES when set (for a look with a browser).
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE ?? 'http://localhost:18400';
const SITES = process.env.APPS_DOMAIN ?? 'apps.example.test';
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function signIn(sub, claims) {
  const jar = {};
  const go = async (url, init = {}) => {
    const u = new URL(url, BASE);
    const own = u.origin === new URL(BASE).origin;
    const res = await fetch(u, { redirect: 'manual', ...init, headers: { accept: 'text/html', ...(own ? { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') } : {}), ...init.headers } });
    if (own) for (const c of res.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); jar[k] = v; }
    return res;
  };
  const authorize = (await go('/login')).headers.get('location');
  const back = await go(authorize, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: sub, claims: JSON.stringify(claims) }) });
  await go(back.headers.get('location'));
  const csrf = /name="csrf" value="([^"]+)"/.exec(await (await go('/')).text())?.[1];
  return {
    jar,
    page: async (p) => (await go(p)).text(),
    post: (p, form = {}) => go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf, ...form }) }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

async function main() {
  const sub = randomUUID();
  const student = await signIn(sub, { email: 'smoke@example.test', name: 'Smoke Test', roles: ['student'] });
  check(!!student.jar.rs_session, 'sign-in through the stand-in login');
  const id = randomUUID();
  const app = `smoke-${id.slice(0, 8)}`;
  const rent = await student.post('/plans/web-app-small/rent', { request_id: id, app, git_url: 'https://git.example.test/a/b.git', env: 'KEY=value', periods: '3' });
  check(rent.headers.get('location') === `/rentals/${id}?notice=rented`, 'rent a web app');
  let page = '';
  for (let i = 0; i < 20 && !page.includes('class="st st-active"'); i++) { await sleep(1000); page = await student.page(`/rentals/${id}`); }
  check(page.includes('class="st st-active"') && page.includes(`https://${app}.${SITES}`), 'it becomes active and shows its address');
  const linux = randomUUID();
  const key = `ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 9)]).toString('base64')}`;
  await student.post('/plans/linux-small/rent', { request_id: linux, image: 'debian-12', ssh_public_key: key, periods: '2' });
  for (let i = 0; i < 20 && !(await student.page(`/rentals/${linux}`)).includes('class="st st-active"'); i++) await sleep(1000);
  check((await student.page('/rentals')).includes('IdentitiesOnly=yes -p'), 'a Linux machine shows its ssh command');
  await student.post(`/rentals/${id}/stop`);
  page = await student.page(`/rentals/${id}`);
  check(page.includes('You stopped it') && page.includes('Charged'), 'stopping charges the used part');

  const admin = await signIn(randomUUID(), { email: 'admin@example.test', name: 'Admin', roles: ['admin'], acr: 'urn:crisper:mfa' });
  check((await admin.page('/admin')).includes('Kill switches'), 'admin with a second factor');
  const weak = await signIn(randomUUID(), { roles: ['admin'] });
  check((await weak.page('/admin')).includes('Second factor required'), 'admin without a second factor is refused');
  await student.post('/report', { target: `https://${app}.${SITES}/`, category: 'phishing', detail: 'Smoke test of the report form.' });
  check((await admin.page('/admin/reports')).includes(app), 'an abuse report reaches the admins');
  if (process.env.COOKIES) writeFileSync(process.env.COOKIES, JSON.stringify({ student: student.jar.rs_session, admin: admin.jar.rs_session, id, linux, sub }), { mode: 0o600 });
}
