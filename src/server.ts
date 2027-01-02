import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import { Gauge, Registry } from 'prom-client';
import { buildApp } from './app.js';
import { Oidc } from './auth/oidc.js';
import { createHttpBackend } from './backends/http.js';
import { createOffBackend } from './backends/off.js';
import { createStubBackend } from './backends/stub.js';
import { type Backend, BackendError } from './backends/types.js';
import { BACKENDS, type BackendName, loadConfig } from './config.js';
import { Poison, startConsumer } from './events/consumer.js';
import { createHttpLedger, createStubLedger } from './ledger/client.js';
import { startLoop } from './loop.js';
import { createMinecraft, createStubMinecraft } from './minecraft.js';
import { clientCredentials } from './oauth.js';
import { createAmqpPublisher } from './outbox/amqp-publisher.js';
import { startRelay } from './outbox/relay.js';
import { Rentals } from './rentals/service.js';
import { UUID } from './rentals/types.js';
import { Clamd } from './storage/scan.js';
import { S3Store } from './storage/store.js';

const config = loadConfig();
const need = (v: string | undefined, name: string): string => {
  if (!v) throw new Error(`${name} is required in this mode`);
  return v;
};
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
const lockPool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });
const registry = new Registry();
registry.setDefaultLabels({ service: config.service });

let log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'> = console;
const proxyLog = { info: (o: object, m: string) => log.info(o, m), warn: (o: object, m: string) => log.warn(o, m), error: (o: object, m: string) => log.error(o, m) };
// An idle connection that breaks (database restart) must not end the process.
for (const p of [pool, lockPool]) p.on('error', (err) => proxyLog.warn({ err: err.message }, 'database connection lost'));

const oidc = new Oidc(pool, {
  issuer: config.oidc.issuer, identityUrl: config.identityUrl, audience: config.oidc.audience, clientId: config.oidc.clientId, clientSecret: config.oidc.clientSecret, scopes: config.oidc.scopes,
  redirectUri: `${config.publicUrl}/auth/callback`,
  onPerson: (sub, stage, real) => rentals.listings.person(sub, stage, real),
});
const tokenEndpoint = async () => (await oidc.discovery()).token_endpoint;

const ledger = config.ledger.mode === 'http'
  ? createHttpLedger({
    baseUrl: need(config.ledger.url, 'LEDGER_URL'), tokenUrl: config.ledger.tokenUrl ?? tokenEndpoint,
    clientId: config.ledger.clientId, clientSecret: need(config.ledger.clientSecret, 'LEDGER_CLIENT_SECRET'),
  })
  : createStubLedger(pool, { startBalance: config.ledger.stubStartBalance });

const real = BACKENDS.some((b) => config.backends[b].mode === 'http');
const backendToken = real
  ? clientCredentials({
    tokenUrl: config.backendAuth.tokenUrl ?? tokenEndpoint, clientId: config.backendAuth.clientId, clientSecret: need(config.backendAuth.clientSecret, 'BACKEND_CLIENT_SECRET'),
    scope: 'rental:backend', resource: config.backendAuth.audience, onError: (status) => new BackendError(503, 'token_failed', `backend token request failed: HTTP ${status}`),
  })
  : undefined;
const backends = Object.fromEntries(BACKENDS.map((b) => [b, config.backends[b].mode === 'http' ? createHttpBackend(b, config.backends[b].url!, backendToken!)
  : config.backends[b].mode === 'off' ? createOffBackend(b)
  : createStubBackend(b, pool, { provisionSeconds: config.stubProvisionSeconds, appsDomain: config.appsDomain })])) as Record<BackendName, Backend>;

const rentals = new Rentals({
  pool, lockPool, ledger, backends, registry, log: proxyLog, s3: config.s3,
  files: config.uploads ? new S3Store(config.uploads, config.uploads.bucket) : undefined, scanner: config.clamav ? new Clamd(config.clamav.host, config.clamav.port) : undefined,
  settings: {
    tokenExemptRoles: config.tokenExemptRoles, limits: config.limits, expiringFraction: config.expiringFraction, graceFraction: config.graceFraction,
    provisionTimeoutSeconds: config.provisionTimeoutSeconds, rentalsPaused: config.rentalsPaused, stoppedKeepDays: config.stoppedKeepDays,
    failedKeepDays: config.failedKeepDays, autoExport: config.autoExport, restoreBackends: config.restoreBackends, usageKeepDays: config.usageKeepDays, envName: config.envName, appsDomain: config.appsDomain,
    ownDomains: [...new Set([config.publicUrl, config.oidc.issuer].map((u) => { try { const h = new URL(u).hostname.toLowerCase(); const p = h.split('.'); return p.length >= 2 ? p.slice(-2).join('.') : h; } catch { return ''; } }).filter(Boolean))],
    uploadsUserBytes: config.uploadsUserBytes, uploadsTotalBytes: config.uploadsTotalBytes,
    weekTz: config.weekTz, exportsBucket: config.s3?.exportsBucket ?? 'exports', autoUpdate: config.autoUpdate,
  },
});

const app = await buildApp({
  pool, rentals, oidc, registry, logLevel: config.logLevel, publicUrl: config.publicUrl, cookieSecure: config.cookieSecure, issuer: config.oidc.issuer,
  ledgerMode: ledger.mode, backendModes: Object.fromEntries(BACKENDS.map((b) => [b, config.backends[b].mode])),
  adminRequireMfa: config.adminRequireMfa, displayTz: config.displayTz, links: config.links, templateUrl: config.templateUrl, gamesUrl: config.gamesUrl, siteSleepMinutes: config.siteSleepMinutes, linuxSleepMinutes: config.linuxSleepMinutes, dataExport: config.dataExport,
  minecraft: config.minecraftAddress ? { address: config.minecraftAddress, api: config.backends['game-lobbies'].mode === 'http' ? createMinecraft(config.backends['game-lobbies'].url!.replace(/\/$/, ''), backendToken!) : createStubMinecraft() } : undefined,
  createdBy: config.createdBy, repoUrl: config.repoUrl,
  ready: { oidc: () => oidc.discovery() },
});
log = app.log;

// Every replica runs these; rows are claimed with SKIP LOCKED. Usage first: after a pause the engine must bill with fresh numbers.
await rentals.metering.pass().catch((err: unknown) => app.log.error({ err }, 'first metering pass failed'));
const failed = (what: string) => (err: unknown) => app.log.error({ err }, `${what} failed`);
const loops = [
  startLoop(async () => {
    while ((await rentals.lifecycle.tick()) > 0) { /* drain what is due */ }
    await rentals.billing.settleDue();
    await rentals.exports.poll();
    await rentals.lifecycle.purge();
    await rentals.advanceQueue();
  }, config.lifecycleIntervalMs, failed('lifecycle pass')),
  startLoop(() => rentals.listings.work(), 5000, failed('listing files')),
  startLoop(() => rentals.metering.pass(), config.meteringIntervalMs, failed('metering pass')),
];

// Without AMQP_URL events stay in the outbox (visible as outbox_pending).
const { url: amqpUrl, exchange, dlx, declare } = config.amqp;
const publisher = amqpUrl ? createAmqpPublisher(amqpUrl, exchange, declare) : undefined;
const relay = publisher ? startRelay(pool, publisher, { producer: config.service, retentionDays: config.outboxRetentionDays, log: app.log }) : undefined;
const consumer = amqpUrl
  ? startConsumer({
    url: amqpUrl, exchange, dlx, declare, queue: config.eventsQueue, pool, log: proxyLog,
    handlers: {
      'user.deleted': async (data) => {
        if (typeof data.user_id !== 'string' || !data.user_id) throw new Poison('user_id is missing');
        await rentals.forgetUser(data.user_id);
      },
      'user.renamed': async (data) => {
        if (typeof data.user_id !== 'string' || typeof data.display_name !== 'string' || !data.display_name.trim() || data.display_name.length > 80) throw new Poison('user_id or display_name is missing');
        await rentals.listings.renamed(data.user_id, data.display_name.trim());
      },
      'rental.state_changed': async (data) => {
        if (typeof data.rental_id !== 'string' || !UUID.test(data.rental_id)) throw new Poison('rental_id is missing');
        await rentals.lookNow(data.rental_id);
      },
    },
  })
  : undefined;

new Gauge({ name: 'event_broker_connected', help: '1 when this copy listens to the broker', registers: [registry], collect() { this.set(consumer?.connected() ? 1 : 0); } });

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    app.log.info(`${sig} received, shutting down`);
    // Docker kills after 20 seconds. Everything half done is in the database and is taken up again at the next start.
    setTimeout(() => { app.log.warn('something did not end in time, leaving'); process.exit(1); }, 15_000).unref();
    // close() waits for requests, and also for connections on which nothing was ever asked (a proxy keeps such ones ready). Those would never end.
    setTimeout(() => app.server.closeAllConnections(), 3000).unref();
    (async () => {
      await app.close();
      await Promise.all([...loops.map((l) => l.stop()), relay?.stop(), consumer?.stop()]);
      await publisher?.close();
      await Promise.all([pool.end(), lockPool.end()]);
    })().then(() => process.exit(0), () => process.exit(1));
  });
}

await app.listen({ host: config.host, port: config.port });
