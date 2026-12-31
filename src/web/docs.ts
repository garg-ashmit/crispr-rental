import type { FastifyInstance } from 'fastify';
import { type PageDeps, send } from './common.js';

/** The documentation. Only what really runs is described (the full text comes with its own step). */
export function registerDocs(app: FastifyInstance, _d: PageDeps): void {
  app.get('/docs', (req, reply) => send(reply, { title: 'Documentation', viewer: req.viewer, active: 'docs', body: '<div class="head"><div><h1 class="t">Documentation</h1><p class="lead">The documentation is being written.</p></div></div>' }));
}
