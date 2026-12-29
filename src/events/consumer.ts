import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import type { Db } from '../db.js';
import type { Log } from '../rentals/types.js';
import { UUID } from '../rentals/types.js';

/** A message that can never be handled: straight to the dead-letter queue. */
export class Poison extends Error {}

export type Handlers = Record<string, (data: Record<string, unknown>) => Promise<void>>;

/** Runs the handler once per envelope id. The handlers are safe to repeat, so the id is stored after the work, not before. */
export async function handleEvent(pool: Db, handlers: Handlers, body: Buffer): Promise<'done' | 'duplicate' | 'ignored'> {
  let e: { id?: unknown; type?: unknown; data?: unknown };
  try { e = JSON.parse(body.toString()) as typeof e; } catch { throw new Poison('not JSON'); }
  if (!e || typeof e.id !== 'string' || !UUID.test(e.id) || typeof e.type !== 'string' || !e.data || typeof e.data !== 'object') throw new Poison('not an event envelope');
  if (!Object.hasOwn(handlers, e.type)) return 'ignored';
  if ((await pool.query('SELECT 1 FROM processed_events WHERE id = $1', [e.id])).rowCount) return 'duplicate';
  await handlers[e.type]!(e.data as Record<string, unknown>);
  await pool.query('INSERT INTO processed_events (id, type) VALUES ($1, $2) ON CONFLICT DO NOTHING', [e.id, e.type]);
  await pool.query(`DELETE FROM processed_events WHERE created_at < now() - interval '90 days'`);
  return 'done';
}

export interface ConsumerOptions {
  url: string; exchange: string; dlx: string; queue: string; pool: Db; handlers: Handlers; log: Log; maxAttempts?: number; retryDelayMs?: number;
  /** Make exchanges, queues and bindings here. Only for a laptop's broker: on the shared one the platform makes them and apps may not. */
  declare?: boolean;
}

/** Tries again after a pause. A poison message, the last attempt and a stop end it: the error comes out. */
export async function withRetries<T>(work: () => Promise<T>, o: { attempts: number; delayMs: number; stopped: AbortSignal; onRetry: (attempt: number, e: Error) => void }): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (e) {
      if (e instanceof Poison || attempt >= o.attempts || o.stopped.aborted) throw e;
      o.onRetry(attempt, e as Error);
      await sleep(o.delayMs, undefined, { signal: o.stopped }).catch(() => undefined);
      if (o.stopped.aborted) throw e;
    }
  }
}

async function declareQueues(ch: amqp.Channel, o: ConsumerOptions): Promise<void> {
  const deadKey = `${o.queue}.dead`;
  await ch.assertExchange(o.exchange, 'topic', { durable: true });
  await ch.assertExchange(o.dlx, 'topic', { durable: true });
  await ch.assertQueue(`${o.queue}.dlq`, { durable: true });
  await ch.bindQueue(`${o.queue}.dlq`, o.dlx, deadKey);
  await ch.assertQueue(o.queue, { durable: true, arguments: { 'x-dead-letter-exchange': o.dlx, 'x-dead-letter-routing-key': deadKey } });
  for (const type of Object.keys(o.handlers)) await ch.bindQueue(o.queue, o.exchange, type);
}

/**
 * Only what we have a right on: RabbitMQ 4.4 refuses even to say whether crisper.dlx exists. Bindings and queue arguments cannot be asked for
 * over AMQP; the message system's own check.sh compares them.
 */
async function checkQueues(ch: amqp.Channel, o: ConsumerOptions): Promise<void> {
  for (const q of [`${o.queue}.dlq`, o.queue]) await ch.checkQueue(q);
}

/**
 * crisper.events --<type>--> <queue>; after maxAttempts, or for a poison message, <queue>.dlq through crisper.dlx. A failed message is kept here,
 * unconfirmed, and tried again: what fails is the database, and then the next message would fail too. A retry queue in the broker would need
 * the right to write to the default exchange, and with it into every other app's queue. What is missing at the broker is waited for, with growing pauses.
 */
export function startConsumer(o: ConsumerOptions): { connected(): boolean; stop(): Promise<void> } {
  const { queue, log } = o;
  let conn: amqp.ChannelModel | undefined;
  let up = false;
  let stopped = false;
  const halt = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let busy: Promise<void> = Promise.resolve();

  let failures = 0;

  /** One next try at a time. A refused connection reports itself twice (its close event and the error); that must not become two tries. */
  function again(): void {
    if (stopped || timer) return;
    timer = setTimeout(() => { timer = undefined; void connect(); }, Math.min(60_000, 5000 * 2 ** failures++));
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    try {
      const c = await amqp.connect(o.url);
      conn = c;
      c.on('error', (e: Error) => log.warn({ err: e.message }, 'event consumer connection error'));
      c.on('close', () => {
        up = false;
        conn = undefined;
        again();
      });
      const ch = await c.createConfirmChannel();
      // A lost channel leaves the connection open but deaf: close it, its close event starts the next try.
      const hangUp = () => { void c.close().catch(() => undefined); };
      ch.on('error', (e: Error) => log.warn({ err: e.message }, 'event channel error'));
      ch.on('close', hangUp);
      await (o.declare ? declareQueues : checkQueues)(ch, o);
      await ch.prefetch(1);
      await ch.consume(queue, (m) => {
        if (m) { busy = busy.then(() => onMessage(ch, m)); return; }
        log.warn({ queue }, 'the broker ended our subscription (queue removed?)');
        hangUp();
      });
      up = true;
      failures = 0;
      log.info({ queue }, 'event consumer connected');
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'event consumer cannot listen, retrying');
      await conn?.close().catch(() => undefined);
      again();
    }
  }

  async function onMessage(ch: amqp.ConfirmChannel, m: amqp.ConsumeMessage): Promise<void> {
    const event_id = m.properties.messageId as unknown;
    try {
      try {
        const outcome = await withRetries(() => handleEvent(o.pool, o.handlers, m.content), {
          attempts: o.maxAttempts ?? 10, delayMs: o.retryDelayMs ?? 30_000, stopped: halt.signal,
          onRetry: (attempts, e) => log.warn({ event_id, attempts, err: e.message }, 'event not handled, will retry'),
        });
        log.info({ event_id, outcome }, 'event handled');
        ch.ack(m);
      } catch (e) {
        // Stopping: back into the queue, for the next start or another copy. Otherwise it is a case for a person.
        const back = halt.signal.aborted && !(e instanceof Poison);
        log.warn({ event_id, err: (e as Error).message }, back ? 'event given back' : 'event moved to the dead-letter queue');
        ch.nack(m, false, back);
      }
    } catch (e) {
      // The channel is gone; the broker delivers the message again.
      log.warn({ err: (e as Error).message }, 'event channel lost');
    }
  }

  void connect();
  return {
    connected: () => up,
    async stop() {
      stopped = true;
      halt.abort();
      clearTimeout(timer);
      await busy;
      await conn?.close().catch(() => undefined);
    },
  };
}
