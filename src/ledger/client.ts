import type { Db } from '../db.js';
import { tx } from '../db.js';
import { clientCredentials } from '../oauth.js';

/**
 * Ledger client for the service client "rental-service" (scopes ledger:hold, ledger:spend, ledger:read; reasons
 * hosting_rental, instance_rental, lobby_rental). We send a REASON, a QUANTITY, a reference and an idempotency key, never an amount.
 *
 *   LEDGER_MODE=http  the real API (Crispr One internal listener). The only mode allowed outside
 *                     development.
 *   LEDGER_MODE=stub  records what the ledger WOULD do in schema ledger_stub, so the whole flow works without it.
 */
export const REASONS = ['hosting_rental', 'instance_rental', 'lobby_rental'] as const;

export interface LedgerRequest {
  userId: string;
  reason: string;
  quantity: number;
  reference: string;
  idempotencyKey: string;
  message?: string;
}

export interface Ledger {
  readonly mode: 'stub' | 'http';
  hold(r: LedgerRequest): Promise<{ holdId: string; amount?: number; expiresAt: Date }>;
  /** Charges `quantity` units of the hold and frees the rest. */
  settle(holdId: string, idempotencyKey: string, quantity: number): Promise<{ amount?: number }>;
  release(holdId: string, idempotencyKey: string): Promise<void>;
  spend(r: LedgerRequest): Promise<{ amount?: number; balanceAfter?: number }>;
  /** balance: what can be spent now, without the tokens already reserved. */
  summary(userId: string): Promise<{ exempt: boolean; balance: number }>;
}

/** A hold is freed by the ledger after this time. */
export const HOLD_SECONDS = 86_400;

/** Codes that must not be retried with the same request (the ledger said no). Everything else (5xx, network) may be retried. */
const TERMINAL = new Set([
  'exempt_role', 'account_inactive', 'unknown_user', 'forbidden_reason', 'unknown_reason', 'invalid_request', 'idempotency_conflict',
  'insufficient_funds', 'insufficient_scope',
]);

export class LedgerError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code);
  }
  /** exempt_role is terminal: "not eligible", never retry. */
  get terminal(): boolean {
    return TERMINAL.has(this.code);
  }
  /** This hold can never be settled (expired, released or unknown): the ledger answered, and said no. */
  get holdLost(): boolean {
    return this.status >= 400 && this.status < 500 && ![401, 403, 408, 425, 429].includes(this.status);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------- http

export interface HttpLedgerOptions {
  baseUrl: string;
  tokenUrl: string | (() => Promise<string>);
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function createHttpLedger(o: HttpLedgerOptions): Ledger {
  const f = o.fetch ?? fetch;
  const getToken = clientCredentials({
    tokenUrl: o.tokenUrl, clientId: o.clientId, clientSecret: o.clientSecret, scope: 'ledger:hold ledger:spend ledger:read',
    timeoutMs: o.timeoutMs, fetch: f, onError: (status) => new LedgerError(502, 'token_failed', `ledger token request failed: HTTP ${status}`),
  });

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await f(`${o.baseUrl.replace(/\/$/, '')}${path}`, {
          method,
          headers: { authorization: `Bearer ${await getToken(attempt > 0)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
        });
      } catch (e) {
        if (e instanceof LedgerError) throw e;
        throw new LedgerError(503, 'unavailable', `ledger unreachable: ${(e as Error).message}`);
      }
      if (res.ok) return (await res.json()) as T;
      const p = (await res.json().catch(() => ({}))) as { code?: string; title?: string; detail?: string };
      // An expired or rotated token: fetch a new one once.
      if (res.status === 401 && attempt === 0) continue;
      throw new LedgerError(res.status, p.code ?? (res.status >= 500 ? 'unavailable' : 'error'), p.detail ?? p.title);
    }
  }

  const body = (r: LedgerRequest) => ({
    user_id: r.userId, reason: r.reason, quantity: r.quantity, reference: r.reference, idempotency_key: r.idempotencyKey,
    ...(r.message ? { message: r.message.slice(0, 300) } : {}),
  });

  return {
    mode: 'http',
    async hold(r) {
      const j = await call<{ hold_id: string; amount?: number; expires_at?: string }>('POST', '/v1/holds', body(r));
      const expires = new Date(j.expires_at ?? '');
      return { holdId: j.hold_id, amount: j.amount, expiresAt: Number.isNaN(expires.getTime()) ? new Date(Date.now() + HOLD_SECONDS * 1000) : expires };
    },
    async settle(holdId, key, quantity) {
      const j = await call<{ amount?: number }>('POST', `/v1/holds/${encodeURIComponent(holdId)}/settle`, { idempotency_key: key, quantity });
      return { amount: j.amount };
    },
    async release(holdId, key) {
      await call('POST', `/v1/holds/${encodeURIComponent(holdId)}/release`, { idempotency_key: key });
    },
    async spend(r) {
      const j = await call<{ amount?: number; balance_after?: number }>('POST', '/v1/spend', body(r));
      return { amount: j.amount, balanceAfter: j.balance_after };
    },
    async summary(userId) {
      const j = await call<{ exempt: boolean; balance: number; available?: number }>('GET', `/v1/users/${encodeURIComponent(userId)}/summary`);
      return { exempt: j.exempt, balance: j.available ?? j.balance };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------- stub

/**
 * Stand-in for the ledger. Each user starts with startBalance tokens; the amount is quantity * unitPrice (the stand-in for the
 * ledger rules table). Holds reserve tokens; settle turns a hold into a spend; release frees it. Idempotent on the key like the
 * real ledger. Teachers never reach it: the caller checks roles first (the real ledger would answer 409 exempt_role).
 */
export function createStubLedger(pool: Db, opts: { startBalance: number; unitPrice?: number; now?: () => Date }): Ledger {
  const now = opts.now ?? (() => new Date());
  const unit = opts.unitPrice ?? 1;
  const check = (r: LedgerRequest) => {
    if (!(REASONS as readonly string[]).includes(r.reason)) throw new LedgerError(403, 'forbidden_reason');
    if (!Number.isInteger(r.quantity) || r.quantity < 1 || r.quantity > 10_000) throw new LedgerError(400, 'invalid_request', 'bad quantity');
    if (!r.idempotencyKey || r.idempotencyKey.length > 200) throw new LedgerError(400, 'invalid_request', 'bad idempotency key');
  };
  const balanceOf = async (q: { query: Db['query'] }, user: string): Promise<number> => {
    const { rows } = await q.query<{ b: string }>(
      `SELECT $2::int + coalesce((SELECT sum(amount) FROM ledger_stub.entries WHERE user_id = $1), 0)
                     - coalesce((SELECT sum(amount) FROM ledger_stub.holds WHERE user_id = $1 AND state = 'held' AND (expires_at IS NULL OR expires_at > $3)), 0) AS b`,
      [user, opts.startBalance, now()],
    );
    return Number(rows[0]!.b);
  };

  return {
    mode: 'stub',
    hold: (r) => tx(pool, async (c) => {
      check(r);
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [r.userId]);
      const prev = await c.query<{ id: string; amount: number; expires_at: Date }>('SELECT id, amount, expires_at FROM ledger_stub.holds WHERE idempotency_key = $1', [r.idempotencyKey]);
      if (prev.rows[0]) return { holdId: prev.rows[0].id, amount: prev.rows[0].amount, expiresAt: prev.rows[0].expires_at };
      const amount = r.quantity * unit;
      if ((await balanceOf(c, r.userId)) < amount) throw new LedgerError(409, 'insufficient_funds', 'Not enough tokens');
      const expiresAt = new Date(now().getTime() + HOLD_SECONDS * 1000);
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ledger_stub.holds (idempotency_key, user_id, reason, amount, state, expires_at) VALUES ($1, $2, $3, $4, 'held', $5) RETURNING id`,
        [r.idempotencyKey, r.userId, r.reason, amount, expiresAt],
      );
      return { holdId: rows[0]!.id, amount, expiresAt };
    }),
    settle: (holdId, key, quantity) => tx(pool, async (c) => {
      const { rows } = await c.query<{ user_id: string; reason: string; amount: number; state: string; expires_at: Date | null }>(
        'SELECT user_id, reason, amount, state, expires_at FROM ledger_stub.holds WHERE id = $1 FOR UPDATE', [holdId]);
      const h = rows[0];
      if (!h) throw new LedgerError(404, 'unknown_hold');
      const done = await c.query<{ amount: number }>('SELECT amount FROM ledger_stub.entries WHERE idempotency_key = $1', [key]);
      if (done.rows[0]) return { amount: -done.rows[0].amount };
      const amount = quantity * unit;
      if (h.state !== 'held' || (h.expires_at && h.expires_at <= now())) throw new LedgerError(409, 'hold_not_open', 'This hold expired or was released');
      if (quantity < 1 || amount > h.amount) throw new LedgerError(400, 'invalid_request', 'bad quantity');
      await c.query(`UPDATE ledger_stub.holds SET state = 'settled', updated_at = now() WHERE id = $1`, [holdId]);
      await c.query('INSERT INTO ledger_stub.entries (idempotency_key, user_id, reason, amount) VALUES ($1, $2, $3, $4)', [key, h.user_id, h.reason, -amount]);
      return { amount };
    }),
    release: (holdId) => tx(pool, async (c) => {
      await c.query(`UPDATE ledger_stub.holds SET state = 'released', updated_at = now() WHERE id = $1 AND state = 'held'`, [holdId]);
    }),
    spend: (r) => tx(pool, async (c) => {
      check(r);
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [r.userId]);
      const prev = await c.query<{ amount: number }>('SELECT amount FROM ledger_stub.entries WHERE idempotency_key = $1', [r.idempotencyKey]);
      if (prev.rows[0]) return { amount: -prev.rows[0].amount, balanceAfter: await balanceOf(c, r.userId) };
      const amount = r.quantity * unit;
      if ((await balanceOf(c, r.userId)) < amount) throw new LedgerError(409, 'insufficient_funds', 'Not enough tokens');
      await c.query('INSERT INTO ledger_stub.entries (idempotency_key, user_id, reason, amount) VALUES ($1, $2, $3, $4)',
        [r.idempotencyKey, r.userId, r.reason, -amount]);
      return { amount, balanceAfter: await balanceOf(c, r.userId) };
    }),
    async summary(userId) {
      return { exempt: false, balance: await balanceOf(pool, userId) };
    },
  };
}
