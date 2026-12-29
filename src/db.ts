import type pg from 'pg';

export type Db = pg.Pool;
/** A pool or a client inside a transaction. */
export type Q = Pick<pg.PoolClient, 'query'>;

export async function tx<T>(pool: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
