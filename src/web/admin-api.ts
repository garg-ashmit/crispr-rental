import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Oidc, Person } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';
import type { Rentals } from '../rentals/service.js';

const FRESH_S = 10 * 60;

/**
 * For the moderator portal: plans, prices, places and limits as data, and the decisions about listings. Server to server with the access token of the
 * person who clicked; the gate does not pass these addresses on. Changes count for new terms, never for one that is paid.
 */
export function registerAdminApi(app: FastifyInstance, d: { rentals: Rentals; oidc: Oidc }): void {
  const { rentals } = d;
  const staff = async (req: FastifyRequest, admin: boolean): Promise<Person> => {
    const p = await d.oidc.person(req.headers.authorization);
    if (!p.roles.includes('admin') && (admin || !p.roles.includes('moderator'))) throw new HttpProblem(403, 'forbidden', admin ? 'For admins only' : 'For moderators and admins only');
    if (!p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');
    if (admin && !(p.authTime && Date.now() / 1000 - p.authTime < FRESH_S)) throw new HttpProblem(403, 'fresh_sign_in_required', 'Please confirm your identity again', 'The second factor must not be older than 10 minutes.');
    return p;
  };
  const user = (p: Person) => ({ sub: p.sub, roles: p.roles });
  const bodyOf = (req: FastifyRequest): Record<string, unknown> => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new HttpProblem(400, 'invalid_request', 'A JSON object is required');
    return req.body as Record<string, unknown>;
  };
  app.addHook('onSend', async (req, reply) => { if (req.url.startsWith('/v1/admin/') || req.url.startsWith('/v1/moderation/')) reply.header('Cache-Control', 'no-store'); });

  const settings = async () => {
    const [plans, places, limits] = await Promise.all([rentals.admin.allPlans(), rentals.admin.places(), rentals.limits()]);
    return {
      plans: plans.filter((p) => p.period === 'week').map((p) => ({
        slug: p.slug, backend: p.backend, name: p.name, description: p.description, active: p.active, units_per_week: p.units_per_period, tokens_per_week: p.display_tokens_per_period, weekly_hours: p.weekly_hours, excluded_images: p.excluded_images,
        cpu_millicores: p.resources.cpu_millicores, memory_mib: p.resources.memory_mib, storage_gib: p.resources.storage_gib, database_mib: Number(p.resources.extra?.database_mib ?? 0), egress_mbps: p.resources.egress_mbps, max_processes: p.resources.max_processes,
      })),
      services: places,
      limits: { max_rentals: limits.maxActivePerUser, creates_per_hour: limits.maxCreatesPerHour, cpu_millicores: limits.cpuMillicores, memory_mib: limits.memoryMib, storage_gib: limits.storageGib },
    };
  };
  app.get('/v1/admin/settings', async (req) => { await staff(req, true); return settings(); });
  app.patch<{ Params: { slug: string } }>('/v1/admin/plans/:slug', async (req) => { const p = await staff(req, true); await rentals.admin.patchPlan(user(p), req.params.slug, bodyOf(req)); return settings(); });
  app.patch<{ Params: { backend: string } }>('/v1/admin/services/:backend', async (req) => { const p = await staff(req, true); await rentals.admin.patchPlaces(user(p), req.params.backend, bodyOf(req)); return settings(); });
  app.patch('/v1/admin/limits', async (req) => { const p = await staff(req, true); await rentals.admin.patchLimits(user(p), bodyOf(req)); return settings(); });

  app.get('/v1/moderation/listings', async (req) => {
    const p = await staff(req, false);
    return {
      items: (await rentals.listings.waitingFor(p.sub)).map((v) => ({
        id: v.id, type: 'listing', kind: v.kind, title: v.title, maker: v.maker, description: v.description, category: v.category, players: v.players, systems: v.systems, how_to_run: v.how_to_run, source_url: v.source_url,
        address: `https://${v.label}`, files: v.files.map((f) => ({ name: f.name, bytes: f.bytes })), created_at: v.created_at, path: `/moderate#v-${v.id}`,
      })),
    };
  });
  app.post<{ Params: { id: string } }>('/v1/moderation/listings/:id', async (req) => {
    const p = await staff(req, false);
    const b = bodyOf(req);
    if (b.decision !== 'approve' && b.decision !== 'refuse') throw new HttpProblem(400, 'invalid_request', 'decision must be approve or refuse');
    await rentals.listings.decide(p.sub, req.params.id, b.decision === 'approve', b.reason);
    return { id: req.params.id, state: b.decision === 'approve' ? 'published' : 'refused' };
  });
}
