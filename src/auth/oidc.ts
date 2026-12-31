import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Db } from '../db.js';
import { HttpProblem } from '../problem.js';

/**
 * Browser sign-in with Crispr One: authorization code flow with PKCE (S256), ID token checked against the issuer's
 * JWKS (iss, aud, exp, nonce). Sessions live in Postgres (no state in memory); the cookie carries a random id, we store its hash.
 */
export interface Session {
  sub: string;
  email: string | null;
  name: string | null;
  roles: string[];
  mfa: boolean;
  csrf: string;
  /** When the person last proved who they are. */
  auth_at: Date | null;
  id_token: string | null;
  /** Lives about 10 minutes and is not renewed; undefined afterwards. */
  access_token: string | null;
}

/** A person, as an access token describes them. */
export interface Person {
  sub: string;
  roles: string[];
  mfa: boolean;
  /** Seconds since 1970: when they signed in, when the token says so. */
  authTime?: number;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface OidcOptions {
  /** The address browsers use; every token must name exactly this one. */
  issuer: string;
  /** Where this server reaches the same issuer (IDENTITY_URL). Unset: the issuer itself. */
  identityUrl?: string;
  /** "aud" of people's access tokens. */
  audience?: string;
  clientId: string;
  clientSecret?: string;
  scopes: string;
  redirectUri: string;
  sessionHours?: number;
  fetch?: typeof fetch;
  /** tests: fixed keys instead of the discovered JWKS */
  keys?: JWTVerifyGetKey;
  /** Told at every sign-in what Crispr One says about the person. */
  onPerson?: (sub: string, stageName: string | null, realName: string | null) => Promise<void>;
}

const MFA = 'urn:crisper:mfa';
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const rebase = (url: string, origin: string): string => { const u = new URL(url); return new URL(u.pathname + u.search, origin).toString(); };
const b64u = (b: Buffer) => b.toString('base64url');
export const hashId = (id: string) => createHash('sha256').update(id).digest('hex');

export class Oidc {
  private disc?: Discovery;
  private keys?: JWTVerifyGetKey;
  private f: typeof fetch;

  constructor(private pool: Db, private o: OidcOptions) {
    this.f = o.fetch ?? fetch;
    this.keys = o.keys;
  }

  async discovery(): Promise<Discovery> {
    if (this.disc) return this.disc;
    const { issuer, identityUrl } = this.o;
    const doc = `${issuer}/.well-known/openid-configuration`;
    const res = await this.f(identityUrl ? rebase(doc, identityUrl) : doc, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`OIDC discovery failed: HTTP ${res.status}`);
    let d = (await res.json()) as Discovery;
    if (d.issuer !== issuer) throw new Error('OIDC discovery issuer does not match OIDC_ISSUER');
    // Crispr One writes the addresses for whoever asks. The browser needs the public ones, this server the internal ones.
    if (identityUrl) {
      d = {
        ...d, authorization_endpoint: rebase(d.authorization_endpoint, issuer), token_endpoint: rebase(d.token_endpoint, identityUrl), jwks_uri: rebase(d.jwks_uri, identityUrl),
        ...(d.end_session_endpoint ? { end_session_endpoint: rebase(d.end_session_endpoint, issuer) } : {}),
      };
    }
    this.disc = d;
    this.keys ??= createRemoteJWKSet(new URL(d.jwks_uri));
    return d;
  }

  /** Checks "Authorization: Bearer <access token of a person>": signature, issuer, audience, expiry. */
  async person(authorization: string | undefined): Promise<Person> {
    const token = /^Bearer ([\w.~+/-]+=*)$/i.exec(authorization ?? '')?.[1];
    if (!token) throw new HttpProblem(401, 'unauthorized', 'Bearer token required');
    try {
      await this.discovery();
      const { payload } = await jwtVerify(token, this.keys!, { issuer: this.o.issuer, audience: this.o.audience ?? 'urn:crisper:api', algorithms: ['ES256'], requiredClaims: ['sub', 'exp'] });
      return { sub: payload.sub!, roles: strings(payload.roles), mfa: payload.acr === MFA, authTime: typeof payload.auth_time === 'number' ? payload.auth_time : undefined };
    } catch (e) {
      // The login server being down is not the caller's fault.
      if (!(e instanceof errors.JOSEError) || e instanceof errors.JWKSTimeout || e.code === 'ERR_JOSE_GENERIC') throw new HttpProblem(503, 'identity_unavailable', 'The token cannot be checked right now');
      throw new HttpProblem(401, 'invalid_token', 'The token is invalid or expired');
    }
  }

  /** Checks the token of another service: its name, what it may do and for whom the token was made. */
  async service(authorization: string | undefined, o: { audience: string; scope: string; client: string }): Promise<void> {
    const token = /^Bearer ([\w.~+/-]+=*)$/i.exec(authorization ?? '')?.[1];
    if (!token) throw new HttpProblem(401, 'unauthorized', 'Bearer token required');
    let payload: Record<string, unknown>;
    try {
      await this.discovery();
      ({ payload } = await jwtVerify(token, this.keys!, { issuer: this.o.issuer, audience: o.audience, algorithms: ['ES256'], requiredClaims: ['exp'] }));
    } catch (e) {
      if (!(e instanceof errors.JOSEError) || e instanceof errors.JWKSTimeout || e.code === 'ERR_JOSE_GENERIC') throw new HttpProblem(503, 'identity_unavailable', 'The token cannot be checked right now');
      throw new HttpProblem(401, 'invalid_token', 'The token is invalid or expired');
    }
    if (!String(payload.scope ?? '').split(' ').includes(o.scope) || String(payload.client_id ?? payload.azp ?? '') !== o.client) throw new HttpProblem(403, 'forbidden', 'This client may not ask here');
  }

  /** Start a sign-in: returns the URL to redirect the browser to. */
  async begin(returnTo: string, fresh = false): Promise<string> {
    const d = await this.discovery();
    const state = b64u(randomBytes(24));
    const verifier = b64u(randomBytes(32));
    const nonce = b64u(randomBytes(16));
    const safeReturn = /^\/(?!\/)[^\s\\]*$/.test(returnTo) ? returnTo : '/';
    await this.pool.query(`DELETE FROM login_flows WHERE created_at < now() - interval '15 minutes'`);
    await this.pool.query('INSERT INTO login_flows (state, code_verifier, nonce, return_to) VALUES ($1, $2, $3, $4)', [state, verifier, nonce, safeReturn]);
    const u = new URL(d.authorization_endpoint);
    u.search = new URLSearchParams({
      client_id: this.o.clientId, response_type: 'code', redirect_uri: this.o.redirectUri, scope: this.o.scopes, state, nonce,
      code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', ...(fresh ? { max_age: '0' } : {}),
    }).toString();
    return u.toString();
  }

  /** Finish a sign-in: exchange the code, verify the ID token, create the session. Returns the cookie value and where to go. */
  async finish(code: string, state: string): Promise<{ sessionId: string; returnTo: string }> {
    const { rows } = await this.pool.query<{ code_verifier: string; nonce: string; return_to: string }>(
      `DELETE FROM login_flows WHERE state = $1 AND created_at > now() - interval '15 minutes' RETURNING code_verifier, nonce, return_to`, [state]);
    const flow = rows[0];
    if (!flow) throw new HttpProblem(400, 'invalid_state', 'This sign-in link expired', 'Please sign in again.');
    const d = await this.discovery();
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
    if (this.o.clientSecret) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.o.clientId)}:${encodeURIComponent(this.o.clientSecret)}`).toString('base64')}`;
    const res = await this.f(d.token_endpoint, {
      method: 'POST', headers, signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: this.o.redirectUri, code_verifier: flow.code_verifier, client_id: this.o.clientId }),
    });
    if (!res.ok) throw new HttpProblem(502, 'token_exchange_failed', 'Sign-in failed', `The login server answered HTTP ${res.status}.`);
    const tok = (await res.json()) as { id_token?: string; access_token?: string; expires_in?: number };
    if (!tok.id_token) throw new HttpProblem(502, 'token_exchange_failed', 'Sign-in failed', 'No ID token.');
    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(tok.id_token, this.keys!, { issuer: this.o.issuer, audience: this.o.clientId }));
    } catch {
      throw new HttpProblem(401, 'invalid_token', 'Sign-in failed', 'The ID token is not valid.');
    }
    if (claims.nonce !== flow.nonce) throw new HttpProblem(401, 'invalid_token', 'Sign-in failed', 'Nonce mismatch.');
    // roles come with the ID token at Crispr One; fall back to the access token (same issuer, verified the same way) if absent.
    let roles = claims.roles;
    if (!Array.isArray(roles) && tok.access_token) {
      try { roles = (await jwtVerify(tok.access_token, this.keys!, { issuer: this.o.issuer })).payload.roles; } catch { roles = undefined; }
    }
    const sessionId = b64u(randomBytes(32));
    await this.pool.query(
      `INSERT INTO sessions (id_hash, sub, email, name, roles, mfa, csrf, id_token, expires_at, access_token, access_expires_at, auth_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(hours => $9), $10, now() + make_interval(secs => $11), to_timestamp($12))`,
      [hashId(sessionId), String(claims.sub), typeof claims.email === 'string' ? claims.email : null, typeof claims.name === 'string' ? claims.name : null,
        strings(roles), claims.acr === MFA, b64u(randomBytes(24)), tok.id_token, this.o.sessionHours ?? 8, tok.access_token ?? null, Number(tok.expires_in ?? 0) - 10, typeof claims.auth_time === 'number' ? claims.auth_time : null]);
    await this.pool.query('DELETE FROM sessions WHERE expires_at < now()');
    const word = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    await this.o.onPerson?.(String(claims.sub), word(claims.name), word(claims.real_name)).catch(() => undefined);
    return { sessionId, returnTo: flow.return_to };
  }

  async session(sessionId: string | undefined): Promise<Session | undefined> {
    if (!sessionId || sessionId.length > 100) return undefined;
    const { rows } = await this.pool.query<Session>(
      `SELECT sub, email, name, roles, mfa, csrf, auth_at, id_token, CASE WHEN access_expires_at > now() THEN access_token END AS access_token
         FROM sessions WHERE id_hash = $1 AND expires_at > now()`, [hashId(sessionId)]);
    return rows[0];
  }

  /** Ends our session; returns the issuer's logout URL (or "/"). */
  async logout(sessionId: string | undefined, postLogout: string): Promise<string> {
    if (!sessionId) return '/';
    const { rows } = await this.pool.query<{ id_token: string | null }>('DELETE FROM sessions WHERE id_hash = $1 RETURNING id_token', [hashId(sessionId)]);
    const d = await this.discovery().catch(() => undefined);
    if (!d?.end_session_endpoint || !rows[0]?.id_token) return '/';
    const u = new URL(d.end_session_endpoint);
    u.search = new URLSearchParams({ id_token_hint: rows[0].id_token, post_logout_redirect_uri: postLogout }).toString();
    return u.toString();
  }
}

