import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import multipart from '@fastify/multipart';
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Oidc } from './auth/oidc.js';
import type { Db } from './db.js';
import { registerOutboxMetrics } from './outbox/relay.js';
import { HttpProblem, problemBody } from './problem.js';
import { ALL_STATES, type Rentals } from './rentals/service.js';
import { registerAdmin } from './web/admin.js';
import { errorPage } from './web/common.js';
import { ASSETS_DIR, setSite } from './web/layout.js';
import { registerListings } from './web/listings.js';
import { registerDocs } from './web/docs.js';
import { registerOrder } from './web/order.js';
import { registerRentals } from './web/rentals.js';
import { registerServices } from './web/services.js';
import { registerAdminApi } from './web/admin-api.js';
import { registerMinecraft } from './web/minecraft.js';
import type { Minecraft } from './minecraft.js';
import type { BackendMode } from './config.js';

/** Over HTTPS the __Host- prefix is used: then no other site below the same domain (such as a student's page) can set this cookie. */
export const sessionCookie = (secure: boolean) => (secure ? '__Host-rs_session' : 'rs_session');
const ASSETS: Record<string, string> = { 'logo-on-light.png': 'image/png', 'logo-on-dark.png': 'image/png', 'montserrat.woff2': 'font/woff2', 'app.css': 'text/css; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8',
  'harbour-hunt.webp': 'image/webp', 'dots-and-boxes.webp': 'image/webp',
};

export interface AppDeps {
  pool: Db;
  rentals: Rentals;
  oidc: Oidc;
  registry: Registry;
  logLevel?: string;
  publicUrl: string;
  cookieSecure: boolean;
  ledgerMode: 'stub' | 'http';
  backendModes: Record<string, BackendMode>;
  adminRequireMfa: boolean;
  displayTz?: string;
  links?: [string, string][];
  templateUrl?: string;
  /** Where the sign-out form may lead: the login server. */
  issuer: string;
  /** The name in the footer, and the public repository. */
  gamesUrl?: string;
  siteSleepMinutes?: number;
  linuxSleepMinutes?: number;
  dataExport?: boolean;
  minecraft?: { api: Minecraft; address: string };
  createdBy?: string;
  repoUrl?: string;
  /** Campus Git signs its push messages with it. Unset: the address does not exist. */
  pushSecret?: string;
  /** extra readiness checks (name -> check) */
  ready?: Record<string, () => Promise<unknown>>;
  logger?: boolean;
  /** tests: where the log goes */
  logStream?: NodeJS.WritableStream;
}

function cookies(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const wantsHtml = (req: FastifyRequest) => !req.url.startsWith('/v1/') && (req.headers.accept ?? '').includes('text/html') || req.method === 'POST' && /^(application\/x-www-form-urlencoded|multipart\/form-data)/.test(req.headers['content-type'] ?? '');

export async function buildApp(d: AppDeps): Promise<FastifyInstance> {
  const SESSION_COOKIE = sessionCookie(d.cookieSecure);
  const app = Fastify({
    logger: d.logger === false ? false : {
      ...(d.logStream ? { stream: d.logStream } : {}),
      level: d.logLevel ?? 'info',
      base: { service: 'rental-service' },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      messageKey: 'msg',
      // No addresses of people and nothing after "?": sign-in codes and user ids travel there.
      serializers: { req: (r: FastifyRequest) => ({ method: r.method, path: r.url.split('?')[0] }) },
    },
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(h) ? h : randomUUID();
    },
    bodyLimit: 64 * 1024,
  });

  await app.register(multipart, { throwFileSizeLimit: false });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    // A field that comes more than once (ticked boxes) becomes a list.
    const out: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
    for (const [k, v] of new URLSearchParams(body as string)) {
      const had = out[k];
      out[k] = had === undefined ? v : ([] as string[]).concat(had, v);
    }
    done(null, out);
  });

  // ---------------------------------------------------------------------------------------------------- metrics
  const reg = d.registry;
  collectDefaultMetrics({ register: reg });
  const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [reg] });
  const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'], registers: [reg] });
  new Gauge({
    name: 'rentals', help: 'Rentals by state', labelNames: ['state'], registers: [reg],
    async collect() {
      const c = await d.rentals.counts().catch(() => ({} as Record<string, number>));
      for (const s of ALL_STATES) this.set({ state: s }, c[s] ?? 0);
    },
  });
  registerOutboxMetrics(reg, d.pool);

  // Only our own script file, nothing inside a page. form-action also covers the redirect after signing out.
  const csp = `default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; font-src 'self'; form-action 'self' ${new URL(d.issuer).origin}; base-uri 'none'; frame-ancestors 'none'`;
  setSite({ home: d.links?.[0]?.[1] ?? d.issuer, createdBy: d.createdBy, repoUrl: d.repoUrl });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    reply.header('Content-Security-Policy', csp);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Frame-Options', 'DENY');
    (req as unknown as { _t: bigint })._t = process.hrtime.bigint();
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    requests.inc({ method: req.method, route, status: reply.statusCode });
    latency.observe({ method: req.method, route }, Number(process.hrtime.bigint() - (req as unknown as { _t: bigint })._t) / 1e9);
  });

  // ---------------------------------------------------------------------------------------------------- session
  app.decorateRequest('viewer', undefined);
  app.addHook('preHandler', async (req) => {
    if (req.url.startsWith('/assets/') || ['/healthz', '/readyz', '/metrics'].includes(req.url)) return;
    const s = await d.oidc.session(cookies(req)[SESSION_COOKIE]);
    if (s) {
      req.viewer = { sub: s.sub, name: s.name, email: s.email, roles: s.roles, csrf: s.csrf, mfa: s.mfa, authAt: s.auth_at };
      req.log = req.log.child({ sub: s.sub });
      if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')) req.viewer.balance = await d.rentals.balance(req.viewer);
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, req, reply) => {
    const p = err instanceof HttpProblem ? err
      : err.statusCode && err.statusCode < 500 ? new HttpProblem(err.statusCode, 'invalid_request', err.message)
        : new HttpProblem(500, 'internal', 'Something went wrong', 'Please try again. If it keeps happening, tell the club with the request id ' + req.id + '.');
    if (p.status >= 500) req.log.error({ err }, 'request failed');
    if (wantsHtml(req)) return errorPage(reply, req.viewer, p);
    return reply.status(p.status).type('application/problem+json').send(problemBody(p, req.url, req.id));
  });
  app.setNotFoundHandler((req, reply) => {
    const p = new HttpProblem(404, 'not_found', 'Page not found');
    if (wantsHtml(req)) return errorPage(reply, req.viewer, p);
    return reply.status(404).type('application/problem+json').send(problemBody(p, req.url, req.id));
  });

  // ---------------------------------------------------------------------------------------------------- health
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (req, reply) => {
    const checks: Record<string, () => Promise<unknown>> = { database: () => d.pool.query('SELECT 1'), ...(d.ready ?? {}) };
    const failed: string[] = [];
    await Promise.all(Object.entries(checks).map(async ([n, c]) => { try { await c(); } catch { failed.push(n); } }));
    if (failed.length) {
      req.log.warn({ failed }, 'not ready');
      return reply.status(503).type('application/problem+json').send(problemBody(new HttpProblem(503, 'not_ready', 'Not ready', `unavailable: ${failed.join(', ')}`), req.url, req.id));
    }
    return { status: 'ready' };
  });
  app.get('/metrics', async (_req, reply) => reply.type(reg.contentType).send(await reg.metrics()));

  app.get<{ Params: { name: string } }>('/assets/:name', async (req, reply) => {
    const type = ASSETS[req.params.name];
    if (!type) throw new HttpProblem(404, 'not_found', 'Not found');
    return reply.type(type).header('Cache-Control', (req.query as { v?: string }).v ? 'public, max-age=31536000, immutable' : 'public, max-age=86400').send(await readFile(join(ASSETS_DIR, req.params.name)));
  });

  // ---------------------------------------------------------------------------------------------------- sign-in
  const cookie = (reply: FastifyReply, value: string, maxAge: number) =>
    reply.header('Set-Cookie', `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${d.cookieSecure ? '; Secure' : ''}`);

  app.get<{ Querystring: { return_to?: string; fresh?: string } }>('/login', async (req, reply) => reply.redirect(await d.oidc.begin(req.query.return_to ?? '/', req.query.fresh === '1'), 302));
  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/auth/callback', async (req, reply) => {
    if (req.query.error || !req.query.code || !req.query.state) throw new HttpProblem(400, 'login_failed', 'Sign-in was cancelled or failed', 'Please try again.');
    const { sessionId, returnTo } = await d.oidc.finish(req.query.code, req.query.state);
    cookie(reply, sessionId, 8 * 3600);
    return reply.redirect(returnTo, 303);
  });
  app.post('/logout', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (req.viewer && b.csrf !== req.viewer.csrf) throw new HttpProblem(403, 'csrf', 'This form expired', 'Please reload the page and try again.');
    const to = await d.oidc.logout(cookies(req)[SESSION_COOKIE], `${d.publicUrl}/`);
    cookie(reply, '', 0);
    return reply.redirect(to, 303);
  });

  const pages = {
    rentals: d.rentals, ledgerMode: d.ledgerMode, backendModes: d.backendModes, adminRequireMfa: d.adminRequireMfa, displayTz: d.displayTz ?? 'UTC', templateUrl: d.templateUrl, gamesUrl: d.gamesUrl, siteSleepMinutes: d.siteSleepMinutes, linuxSleepMinutes: d.linuxSleepMinutes, dataExport: d.dataExport, minecraft: d.minecraft,
  };
  registerOrder(app, pages);
  registerListings(app, pages);
  registerDocs(app, pages);
  registerRentals(app, pages);
  registerAdmin(app, pages);
  registerMinecraft(app, pages);
  registerAdminApi(app, { rentals: d.rentals, oidc: d.oidc });
  registerServices(app, { rentals: d.rentals, oidc: d.oidc, pushSecret: d.pushSecret, publicUrl: d.publicUrl, dataExport: !!d.dataExport });
  return app;
}
