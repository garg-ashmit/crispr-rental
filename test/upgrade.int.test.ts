import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { url } from './helpers.js';

const suite = url ? describe : describe.skip;

/** A database of the first version, with rentals in it, is upgraded in place. */
suite('upgrade from the first version', () => {
  const admin = new pg.Client({ connectionString: url });
  const name = `rental_upgrade_${process.pid}`;
  const target = url ? Object.assign(new URL(url), { pathname: `/${name}` }).toString() : '';
  const migrate = (...args: string[]) => execFileSync('node', ['node_modules/node-pg-migrate/bin/node-pg-migrate.js', ...args, '-m', 'migrations', '--migration-file-language', 'sql'], { env: { ...process.env, DATABASE_URL: target }, stdio: 'pipe' });
  beforeAll(async () => { await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); });
  afterAll(async () => { await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end(); });

  it('keeps running rentals, releases half-made ones and survives doubled site names', async () => {
    migrate('up', '3');
    const db = new pg.Client({ connectionString: target });
    await db.connect();
    const plan = (await db.query(`SELECT id FROM plans WHERE slug = 'static-site'`)).rows[0].id;
    const add = async (state: string, app: string, until: string | null, hold: string | null = null) => {
      const id = randomUUID();
      await db.query(`INSERT INTO rentals (id, owner_sub, plan_id, backend, label, spec, state, token_exempt, hold_id, periods_paid, active_until) VALUES ($1,'u',$2,'hosting','l',$3,$4,false,$5,3,$6)`, [id, plan, { app }, state, hold, until]);
      return id;
    };
    const hold = (await db.query(`INSERT INTO ledger_stub.holds (idempotency_key, user_id, reason, amount, state) VALUES ('k','u','hosting_rental',3,'held') RETURNING id`)).rows[0].id;
    const live = await add('active', 'same', '2027-02-01T00:00:00Z');
    const old = await add('stopped', 'same', '2026-12-01T00:00:00Z');
    const half = await add('requested', 'half', null, hold);

    migrate('up');
    const get = async (id: string) => (await db.query('SELECT * FROM rentals WHERE id = $1', [id])).rows[0];
    expect(await get(live)).toMatchObject({ state: 'active', claim_name: 'same', periods_used: 3, periods_planned: 3, period: 'day', price_per_period: 1 });
    expect((await get(old)).claim_name).toBeNull();
    expect((await get(half)).state).toBe('failed');
    expect((await db.query('SELECT state FROM ledger_stub.holds')).rows[0].state).toBe('released');
    expect((await db.query('SELECT state, ends_at FROM billing_periods WHERE rental_id = $1', [live])).rows[0]).toEqual({ state: 'settled', ends_at: new Date('2027-02-01T00:00:00Z') });
    expect((await db.query(`SELECT description FROM plans WHERE slug = 'linux-small'`)).rows[0].description).toMatch(/^Your own Linux machine, reached over SSH. You choose the system. 1 CPU/);
    await db.end();
    migrate('down');
    migrate('up');
  }, 60_000);
});
