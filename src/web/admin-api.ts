import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Oidc, Person } from '../auth/oidc.js';
import { HttpProblem } from '../problem.js';
import { PROBLEM_LABEL, type Problem } from '../rentals/problems.js';
import { LIVE_STATES, type Rentals } from '../rentals/service.js';
import type { Rental } from '../rentals/types.js';
import { BACKEND_LABEL, reasonText } from './common.js';

const FRESH_S = 10 * 60;

/**
 * For the moderator portal: plans, prices, places and limits as data, and the decisions about listings. Server to server with the access token of the
 * person who clicked; the gate does not pass these addresses on. Changes count for new terms, never for one that is paid.
 */
export function registerAdminApi(app: FastifyInstance, d: { rentals: Rentals; oidc: Oidc }): void {
  const { rentals } = d;
  /** fresh: a change that costs somebody something needs a second factor of the last 10 minutes; looking does not. */
  const staff = async (req: FastifyRequest, admin: boolean, fresh = admin): Promise<Person> => {
    const p = await d.oidc.person(req.headers.authorization);
    if (!p.roles.includes('admin') && (admin || !p.roles.includes('moderator'))) throw new HttpProblem(403, 'forbidden', admin ? 'For admins only' : 'For moderators and admins only');
    if (!p.mfa) throw new HttpProblem(403, 'second_factor_required', 'Second factor required');
    if (fresh && !(p.authTime && Date.now() / 1000 - p.authTime < FRESH_S)) throw new HttpProblem(403, 'fresh_sign_in_required', 'Please confirm your identity again', 'The second factor must not be older than 10 minutes.');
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
  app.get('/v1/admin/settings', async (req) => { await staff(req, true, false); return settings(); });

  // ---- running rentals, abuse reports and the switches
  const rental = (r: Rental, problem?: Problem) => ({
    id: r.id, label: r.label, backend: r.backend, plan: r.plan_name ?? null, state: r.state, owner_sub: r.owner_sub, owner: r.owner_email ?? null, locked: r.admin_locked,
    created_at: r.created_at, why_stopped: r.stop_reason ? reasonText(r.stop_reason) : null, problem: problem ? { text: PROBLEM_LABEL[problem.problem], since: problem.since } : null,
    restricted: r.restricted ?? null,
    can: LIVE_STATES.includes(r.state) ? ['stop'] : r.state === 'deleted' ? [] : [...(r.admin_locked ? ['unlock'] : []), ...(r.state === 'stopped' || r.state === 'failed' ? ['delete'] : [])],
  });
  app.get<{ Querystring: { state?: string; owner?: string; backend?: string; problems?: string } }>('/v1/admin/rentals', async (req) => {
    await staff(req, true, false);
    const q = req.query, found = new Map((await rentals.admin.problems()).map((p) => [p.id, p]));
    const list = await (q.problems ? rentals.admin.byIds([...found.keys()]) : rentals.admin.list({ ...(q.state ? { state: q.state } : {}), ...(q.owner ? { owner: q.owner } : {}), ...(q.backend ? { backend: q.backend } : {}) }));
    return { items: list.slice(0, 200).map((r) => rental(r, found.get(r.id))), problems: found.size, counts: await rentals.counts() };
  });
  app.post<{ Params: { id: string; what: string } }>('/v1/admin/rentals/:id/:what', async (req) => {
    const p = await staff(req, true), { id, what } = req.params, reason = String(bodyOf(req).reason ?? '');
    if (what === 'stop') await rentals.admin.stop(user(p), id, reason);
    else if (what === 'unlock') await rentals.admin.unlock(user(p), id);
    else if (what === 'delete') await rentals.admin.remove(user(p), id, reason);
    else throw new HttpProblem(404, 'not_found', 'Not found');
    return { ok: true };
  });
  app.get<{ Querystring: { state?: string } }>('/v1/admin/reports', async (req) => {
    await staff(req, true, false);
    const state = ['resolved', 'dismissed'].includes(req.query.state ?? '') ? req.query.state! : 'open';
    return { items: (await rentals.admin.reports(state)).map((a) => ({
      id: a.id, category: a.category, target: a.target, detail: a.detail, state: a.state, created_at: a.created_at, handled_at: a.handled_at ?? null, resolution: a.resolution ?? null,
      rental: a.rental_id ? { id: a.rental_id, label: a.rental_label, state: a.rental_state } : null,
    })) };
  });
  app.post<{ Params: { id: string } }>('/v1/admin/reports/:id', async (req) => {
    const p = await staff(req, true), b = bodyOf(req);
    if (!['stop', 'resolve', 'dismiss'].includes(String(b.do))) throw new HttpProblem(400, 'invalid_request', 'do must be stop, resolve or dismiss');
    await rentals.admin.handleReport(user(p), req.params.id, { dismiss: b.do === 'dismiss', stop: b.do === 'stop', note: String(b.note ?? '') });
    return { ok: true };
  });
  const switches = async () => ({ items: (await rentals.admin.controls()).map((c) => ({ scope: c.scope, name: c.scope === '*' ? 'Everything' : BACKEND_LABEL[c.scope as keyof typeof BACKEND_LABEL] ?? c.scope, paused: c.paused, reason: c.reason, since: c.paused ? c.updated_at : null, allowed: c.allowed_subs.length })) });
  app.get('/v1/admin/controls', async (req) => { await staff(req, true, false); return switches(); });
  app.post('/v1/admin/controls', async (req) => {
    const p = await staff(req, true), b = bodyOf(req);
    if (!['open', 'pause', 'stop'].includes(String(b.do))) throw new HttpProblem(400, 'invalid_request', 'do must be open, pause or stop');
    const stopping = await rentals.admin.control(user(p), String(b.scope), b.do !== 'open', String(b.reason ?? ''), b.do === 'stop');
    return { ...(await switches()), stopping };
  });

  app.get('/v1/admin/blocked', async (req) => {
    await staff(req, true, false);
    return { items: await rentals.admin.blockedPeople() };
  });
  app.post('/v1/admin/blocked', async (req) => {
    const p = await staff(req, true), b = bodyOf(req);
    await rentals.admin.blockPerson(user(p), String(b.owner_sub ?? ''), String(b.reason ?? ''));
    return { ok: true, items: await rentals.admin.blockedPeople() };
  });
  app.post<{ Params: { sub: string } }>('/v1/admin/blocked/:sub/lift', async (req) => {
    const p = await staff(req, true);
    await rentals.admin.unblockPerson(user(p), req.params.sub);
    return { ok: true, items: await rentals.admin.blockedPeople() };
  });
  app.delete<{ Params: { sub: string } }>('/v1/admin/blocked/:sub', async (req) => {
    const p = await staff(req, true);
    await rentals.admin.unblockPerson(user(p), req.params.sub);
    return { ok: true };
  });

  app.patch<{ Params: { slug: string } }>('/v1/admin/plans/:slug', async (req) => { const p = await staff(req, true); await rentals.admin.patchPlan(user(p), req.params.slug, bodyOf(req)); return settings(); });
  app.patch<{ Params: { backend: string } }>('/v1/admin/services/:backend', async (req) => { const p = await staff(req, true); await rentals.admin.patchPlaces(user(p), req.params.backend, bodyOf(req)); return settings(); });
  app.patch('/v1/admin/limits', async (req) => { const p = await staff(req, true); await rentals.admin.patchLimits(user(p), bodyOf(req)); return settings(); });

  app.get('/v1/moderation/listings', async (req) => {
    await staff(req, false);
    return {
      items: (await rentals.listings.listed()).map((v) => ({
        id: v.id, type: 'listing', kind: v.kind, title: v.title, maker: v.maker, description: v.description, category: v.category, players: v.players, systems: v.systems, how_to_run: v.how_to_run, source_url: v.source_url,
        external_url: v.external_url, server_address: v.server_address,
        address: v.external_url || `https://${v.label}`, files: v.files.map((f) => ({ name: f.name, bytes: f.bytes })), created_at: v.decided_at ?? v.created_at, path: v.kind === 'game' ? '/games' : '/hosting',
      })),
    };
  });
  app.post<{ Params: { id: string } }>('/v1/moderation/listings/:id', async (req) => {
    const p = await staff(req, false);
    const b = bodyOf(req);
    if (b.decision !== 'take_down') throw new HttpProblem(400, 'invalid_request', 'decision must be take_down');
    await rentals.listings.takeDown(p.sub, req.params.id, b.reason);
    return { id: req.params.id, state: 'refused' };
  });
}
