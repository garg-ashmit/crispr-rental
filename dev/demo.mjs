// Try the app without anything else:   npm run demo   and open http://localhost:18400
// The login page here is a stand-in that lets everybody in as anybody. It lives only in this file, and the app refuses such a login at a real address.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Another port: DEMO_PORT=18500 npm run demo   (the login page is one above it)
const PORT = Number(process.env.DEMO_PORT ?? 18400), ISS = `http://localhost:${PORT + 1}`, APP = `http://localhost:${PORT}`, BACK = `${APP}/auth/callback`;
const { publicKey, privateKey } = await generateKeyPair('ES256'), jwk = { ...(await exportJWK(publicKey)), kid: 'demo', alg: 'ES256', use: 'sig' }, codes = new Map();
const sign = (claims, aud, sub) => new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'demo' }).setIssuer(ISS).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime('10m').sign(privateKey);
const MFA = 'urn:crisper:mfa', PEOPLE = [
  ['Student', { name: 'Mira Berg', roles: ['student'] }], ['Teacher (pays nothing)', { name: 'Noa Lind', roles: ['teacher'] }],
  ['Admin', { name: 'Kim Sand', roles: ['admin'], acr: MFA }], ['Admin without a second factor', { name: 'Kim Sand', roles: ['admin'] }],
].map(([label, claims], i) => ({ label, sub: `00000000-0000-4000-8000-00000000000${Math.min(i, 2) + 1}`, claims: { email: `${claims.roles[0]}@example.test`, ...claims } }));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

createServer(async (q, r) => {
  const u = new URL(q.url, ISS), p = u.searchParams, json = (v, s = 200) => { r.writeHead(s, { 'content-type': 'application/json' }); r.end(JSON.stringify(v)); };
  let raw = ''; for await (const c of q) raw += c;
  const f = new URLSearchParams(raw);
  if (u.pathname === '/.well-known/openid-configuration') return json({ issuer: ISS, authorization_endpoint: `${ISS}/auth`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks`, end_session_endpoint: `${ISS}/end` });
  if (u.pathname === '/jwks') return json({ keys: [jwk] });
  if (u.pathname === '/end') { r.writeHead(303, { location: APP }); return r.end(); }
  if (u.pathname === '/auth' && p.get('redirect_uri') === BACK) {
    if (q.method === 'POST') {
      const code = randomUUID();
      codes.set(code, { sub: f.get('username'), claims: JSON.parse(f.get('claims')), nonce: p.get('nonce'), aud: p.get('client_id'), challenge: p.get('code_challenge') });
      r.writeHead(303, { location: `${BACK}?${new URLSearchParams({ code, state: p.get('state') })}` });
      return r.end();
    }
    r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return r.end(`<!doctype html><title>Stand-in login</title><body style="font:16px sans-serif;max-width:30em;margin:3em auto;padding:0 16px"><h1>Stand-in login</h1><p>Who are you?</p>${PEOPLE.map((x) =>
      `<form method="post"><input type="hidden" name="username" value="${x.sub}"><input type="hidden" name="claims" value="${esc(JSON.stringify(x.claims))}"><p><button style="font:inherit;padding:8px 16px">${esc(x.label)}</button></p></form>`).join('')}`);
  }
  if (u.pathname === '/token') {
    const c = codes.get(f.get('code')); codes.delete(f.get('code'));
    if (!c || createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return json({ error: 'invalid_grant' }, 400);
    return json({ id_token: await sign({ ...c.claims, nonce: c.nonce, auth_time: Math.floor(Date.now() / 1000) }, c.aud, c.sub), access_token: await sign(c.claims, 'urn:crisper:api', c.sub), expires_in: 600 });
  }
  json({ error: 'not_found' }, 404);
}).listen(PORT + 1, '127.0.0.1');

// Only what the demo needs: no setting of another installation in this terminal may slip in.
for (const k of Object.keys(process.env)) if (/^(OIDC|LEDGER|BACKEND|AMQP|S3|IDENTITY|COOKIE)_|^(ENV_NAME|PUBLIC_URL|PORT|APPS_DOMAIN)$/.test(k)) delete process.env[k];
Object.assign(process.env, {
  DATABASE_URL: process.env.DEMO_DB ?? 'postgres://postgres:test@127.0.0.1:55432/rental', LISTEN_HOST: '127.0.0.1', PORT: String(PORT), GAMES_URL: process.env.GAMES_URL ?? 'https://games.example.org', MINECRAFT_ADDRESS: 'minecraft.example.org', SITE_SLEEP_MINUTES: '180', LINUX_SLEEP_MINUTES: '30', CREATED_BY: process.env.CREATED_BY ?? 'the club', REPO_URL: 'https://github.com/garg-ashmit/crispr-rental', PUBLIC_URL: APP, DISPLAY_TZ: process.env.DISPLAY_TZ ?? 'Asia/Kolkata', OIDC_ISSUER: ISS, LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
  PORTAL_LINKS: JSON.stringify([['Crispr One', `${APP}/`], ['Rentals', `${APP}/`]]),
});
await import('../src/server.ts');
console.log(`Open ${APP}      (stop: Ctrl+C, then dev/test-pg.sh stop)`);
