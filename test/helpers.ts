import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Registry } from 'prom-client';
import { createStubBackend } from '../src/backends/stub.js';
import type { Backend } from '../src/backends/types.js';
import { BACKENDS, type BackendName } from '../src/config.js';
import { createStubLedger, type Ledger } from '../src/ledger/client.js';
import { Rentals, type Settings } from '../src/rentals/service.js';

export const url = process.env.TEST_DATABASE_URL;
export const STUDENT = { sub: '00000000-0000-4000-8000-000000000001', email: 'aarav@example.test', roles: ['student'] };
export const OTHER = { sub: '00000000-0000-4000-8000-000000000003', email: 'isha@example.test', roles: ['student'] };
export const TEACHER = { sub: '00000000-0000-4000-8000-000000000002', email: 'tara@example.test', roles: ['teacher'] };
export const ADMIN = { sub: '00000000-0000-4000-8000-000000000009', email: 'admin@example.test', roles: ['admin'] };

const field = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, b.length >> 8, b.length & 255]), b]);
export const sshKey = (type: string, ...parts: Buffer[]) => `${type} ${Buffer.concat([field(Buffer.from(type)), ...parts.map(field)]).toString('base64')}`;
export const KEY = sshKey('ssh-ed25519', Buffer.alloc(32, 7));
export const SITE = (app: string) => ({ app, git_url: 'https://git.example.test/a/site.git' });
export const LINUX = { image: 'ubuntu-24.04', ssh_public_key: KEY };
export const quiet = { warn: () => undefined, info: () => undefined, error: () => undefined };

export const HOUR = 3600;
export const DAY = 86_400;
export const WEEK = 7 * DAY;

/** A whole core on a real PostgreSQL with a clock the test moves. */
export class World {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  lockPool = new pg.Pool({ connectionString: url, max: 5 });
  clock = new Date('2026-11-20T10:00:00Z');
  now = () => this.clock;
  ledger!: Ledger;
  backends!: Record<BackendName, Backend>;
  rentals!: Rentals;
  settings: Settings = {
    tokenExemptRoles: ['teacher'], limits: { maxActivePerUser: 3, maxCreatesPerHour: 10, cpuMillicores: 4000, memoryMib: 4096, storageGib: 40, reportsPerHour: 5 },
    expiringFraction: 0.25, graceFraction: 0.25, provisionTimeoutSeconds: 900, rentalsPaused: false, stoppedKeepDays: 7, failedKeepDays: 3, autoExport: true,
    usageKeepDays: 90, envName: 'dev', exportsBucket: 'exports', weekTz: 'Asia/Kolkata', restoreBackends: ['hosting', 'linux-instances'], autoUpdate: true, appsDomain: 'apps.example.org',
  };

  async reset(startBalance = 10): Promise<void> {
    await this.pool.query(`TRUNCATE rentals, billing_periods, usage_records, usage_cursors, rental_exports, abuse_reports, processed_events, outbox, queue_entries, running_hours, app_limits, sessions, login_flows,
      ledger_stub.holds, ledger_stub.entries, backend_stub.rentals, backend_stub.runs CASCADE`);
    await this.pool.query(`UPDATE controls SET paused = false, reason = ''`);
    // Plans of the first version are still under contract for whoever rents them, so the tests of their terms stay.
    await this.pool.query(`UPDATE plans SET active = true`);
    await this.pool.query(`UPDATE service_places SET places = CASE backend WHEN 'linux-instances' THEN 15 END, paid_only = CASE backend WHEN 'linux-instances' THEN 5 ELSE 0 END`);
    await this.pool.query(`ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only; DELETE FROM audit_log; ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only;
      ALTER TABLE ledger_calls DISABLE TRIGGER ledger_calls_append_only; DELETE FROM ledger_calls; ALTER TABLE ledger_calls ENABLE TRIGGER ledger_calls_append_only`);
    this.clock = new Date('2026-11-20T10:00:00Z');
    this.ledger = createStubLedger(this.pool, { startBalance, now: this.now });
    this.backends = Object.fromEntries(BACKENDS.map((b) => [b, createStubBackend(b, this.pool, { provisionSeconds: 5, appsDomain: 'apps.example.org', now: this.now })])) as Record<BackendName, Backend>;
    this.build();
  }

  build(over: Partial<Settings> = {}, exports = true): void {
    this.rentals = new Rentals({
      pool: this.pool, lockPool: this.lockPool, ledger: this.ledger, backends: this.backends, settings: { ...this.settings, ...over }, registry: new Registry(), now: this.now, log: quiet,
      s3: exports ? { endpoint: 'http://s3.test:3900', region: 'garage', accessKey: 'AK', secretKey: 'SK', forcePathStyle: true } : undefined,
    });
  }

  async drain(): Promise<void> {
    for (let i = 0; i < 100 && (await this.rentals.lifecycle.tick()) > 0; i++);
    await this.rentals.billing.settleDue();
  }

  jump(seconds: number): void {
    this.clock = new Date(this.clock.getTime() + seconds * 1000);
  }

  /** Lets time pass in steps, with the background work of a real server. */
  async pass(seconds: number, step = 300, meter = true): Promise<void> {
    for (let left = seconds; left > 0; left -= step) {
      this.jump(Math.min(step, left));
      if (meter) await this.rentals.metering.pass();
      await this.drain();
      await this.rentals.exports.poll();
      await this.rentals.lifecycle.purge();
    }
  }

  rent = async (u: typeof STUDENT, plan: string, input: Record<string, unknown>, id: string = randomUUID()) => (await this.rentals.rent(u, plan, input, id)).rental;
  /** Rents and waits until it runs. */
  async up(u: typeof STUDENT, plan: string, input: Record<string, unknown>) {
    const r = await this.rent(u, plan, input);
    await this.drain();
    this.jump(6);
    await this.drain();
    return this.get(r.id);
  }
  get = async (id: string) => (await this.rentals.get(id))!;
  balance = async (sub: string) => (await this.ledger.summary(sub)).balance;
  calls = async (id: string) => (await this.rentals.ledgerHistory(id)).reverse().map((h) => `${h.op}:${h.outcome}:${h.quantity}`);
  periods = async (id: string) => (await this.rentals.periods(id)).reverse().map((p) => `${p.state}:${p.quantity}`);
  close = () => Promise.all([this.pool.end(), this.lockPool.end()]);
}
