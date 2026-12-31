import type { FastifyInstance } from 'fastify';
import type { Oidc } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';
import { exportPerson } from '../rentals/export-data.js';
import type { Rentals } from '../rentals/service.js';
import { signedBy } from '../rentals/push.js';

const PER_MINUTE = 60;

/** Addresses for other servers of the platform. Browsers never need them; the gate does not pass them on. */
export function registerServices(app: FastifyInstance, d: { rentals: Rentals; oidc: Oidc; pushSecret?: string; publicUrl: string; dataExport: boolean }): void {
  // The gate puts X-Forwarded-For on everything it passes on, so a request with it comes from outside.
  app.addHook('onRequest', async (req) => {
    const path = req.url.split('?')[0]!;
    if (req.headers['x-forwarded-for'] !== undefined && (path === '/metrics' || path.startsWith('/hooks/') || path.startsWith('/v1/moderation') || path.startsWith('/v1/admin/') || path.startsWith('/internal/'))) throw new HttpProblem(404, 'not_found', 'Page not found');
  });

  // ---------------------------------------------------------------------------------------------- staff app
  const calls = new Map<string, number[]>();
  const allowed = (sub: string): boolean => {
    const now = Date.now();
    if (calls.size > 1000) calls.clear();
    const recent = (calls.get(sub) ?? []).filter((t) => t > now - 60_000);
    if (recent.length < PER_MINUTE) recent.push(now);
    else return false;
    calls.set(sub, recent);
    return true;
  };
  app.get('/v1/moderation/summary', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const p = await d.oidc.person(req.headers.authorization);
    const admin = p.roles.includes('admin');
    if (!admin && !p.roles.includes('moderator')) throw new HttpProblem(403, 'forbidden', 'For moderators and admins only');
    if (!p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');
    if (!allowed(p.sub)) throw new HttpProblem(429, 'rate_limited', 'Too many requests');
    const l = await d.rentals.listings.waitingSummary(p.sub);
    const listings = { kind: 'listings', label: 'Listings waiting', waiting: l.waiting, oldest_at: l.oldest?.toISOString() ?? null, path: '/moderate' };
    if (!admin) return { app: 'rental-service', items: [listings] }; // the rest is decided by admins
    const s = await d.rentals.admin.problemSummary();
    return { app: 'rental-service', items: [{ kind: 'problems', label: 'Rentals with a problem', waiting: s.waiting, oldest_at: s.oldest?.toISOString() ?? null, path: '/admin?problems=1' }, listings] };
  });

  // ---------------------------------------------------------------------------------------------- "Download my data" of Crispr One
  if (d.dataExport) {
    app.get<{ Params: { sub: string } }>('/internal/v1/export/:sub', async (req, reply) => {
      await d.oidc.service(req.headers.authorization, { audience: 'urn:crisper:export', scope: 'export:read', client: 'crisper-one' });
      req.log.info({ about: req.params.sub }, 'data of a person given to Crispr One');
      return reply.header('Cache-Control', 'no-store').send(await exportPerson(d.rentals, req.params.sub, d.publicUrl));
    });
  }

  // ---------------------------------------------------------------------------------------------- push from Campus Git
  const secret = d.pushSecret;
  if (!secret) return;
  void app.register(async (hooks) => {
    // The signature covers the bytes as they came, so nothing may parse them first.
    hooks.removeAllContentTypeParsers();
    hooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    hooks.post('/hooks/campus-git', { bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!signedBy(secret, body, req.headers['x-forgejo-signature'])) throw new HttpProblem(401, 'bad_signature', 'The signature does not match');
      const out = req.headers['x-forgejo-event'] === 'push' ? await d.rentals.push.receive(body) : { ignored: 'not a push' };
      req.log.info({ out }, 'message from campus git');
      return reply.status(202).send(out);
    });
  });
}
