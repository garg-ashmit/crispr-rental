import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Poison, startConsumer } from '../src/events/consumer.js';
import { createAmqpPublisher } from '../src/outbox/amqp-publisher.js';
import { quiet } from './helpers.js';

// A real RabbitMQ 4.4.2 with the rights such a shared broker should give: our user may create nothing. By hand: npm run test:broker
const suite = process.env.TEST_BROKER ? describe : describe.skip;
const address = (user: string) => `amqp://${user}:test@127.0.0.1:55674/`;
const ctl = (...a: string[]) => execFileSync(process.env.CONTAINER_ENGINE || 'podman', ['exec', 'rental-test-mq', 'rabbitmqctl', '-q', ...a], { encoding: 'utf8' });
const X = 'crisper.events', DLX = 'crisper.dlx', Q = 'rental-service.events', DLQ = `${Q}.dlq`, NONE = '^(?!)';
const HEARD = ['rental.state_changed', 'user.deleted'];

suite('the shared broker', () => {
  let op: amqp.ChannelModel;
  let ch: amqp.ConfirmChannel;
  let seen: string[];
  const open: { stop(): Promise<void> }[] = [];

  /** What the operator of the broker makes for us. */
  const makeQueues = async () => {
    await ch.assertQueue(DLQ, { durable: true });
    await ch.bindQueue(DLQ, DLX, `${Q}.dead`);
    await ch.assertQueue(Q, { durable: true, arguments: { 'x-dead-letter-exchange': DLX, 'x-dead-letter-routing-key': `${Q}.dead` } });
    for (const e of HEARD) await ch.bindQueue(Q, X, e);
  };
  const rights = () => {
    ctl('set_topic_permissions', '-p', '/', 'rental-service', X, '^(rental\\.lifecycle_changed)$', NONE);
    ctl('set_permissions', '-p', '/', 'rental-service', NONE, '^(crisper\\.events)$', '^(rental-service\\.events|rental-service\\.events\\.dlq)$');
  };
  const listen = (user = 'rental-service', declare = false) => {
    const hear = async (d: Record<string, unknown>) => { if (d.bad) throw new Poison('bad'); seen.push(String(d.n)); };
    const c = startConsumer({
      url: address(user), exchange: X, dlx: DLX, queue: Q, declare, log: process.env.SHOW ? { info: console.log, warn: console.log, error: console.log } : quiet, pool: { query: async () => ({ rowCount: 0, rows: [] }) } as never,
      handlers: Object.fromEntries(HEARD.map((t) => [t, hear])),
    });
    open.push(c);
    return c;
  };
  const envelope = (type: string, data = {}) => ({ id: randomUUID(), type, version: 1, occurred_at: new Date().toISOString(), producer: 'test', data });
  const send = async (type: string, data: object) => { ch.publish(X, type, Buffer.from(JSON.stringify(envelope(type, data)))); await ch.waitForConfirms(); };
  const until = async (f: () => unknown, s = 25) => { for (let i = 0; i < s * 5; i++) { if (await f()) return; await sleep(200); } throw new Error(`waited ${s} s for ${f}`); };
  const queues = () => ctl('list_queues', '--no-table-headers', 'name').split('\n').filter(Boolean).sort();

  beforeAll(async () => {
    if (!ctl('list_users').includes('rental-service')) ctl('add_user', 'rental-service', 'test');
    op = await amqp.connect(address('operator'));
    ch = await op.createConfirmChannel();
    for (const x of [X, DLX]) await ch.assertExchange(x, 'topic', { durable: true });
    rights(); // after the exchange: topic rights belong to it
  });
  beforeEach(async () => { seen = []; for (const q of [Q, DLQ]) await ch.deleteQueue(q); });
  afterEach(async () => { for (const c of open.splice(0)) await c.stop(); });
  afterAll(() => op?.close());

  it('waits for its queues, makes none itself, and hears its events once they are there', async () => {
    const c = listen();
    await sleep(2000);
    expect([c.connected(), queues()]).toEqual([false, []]);
    await makeQueues();
    await until(() => c.connected());
    await send('user.deleted', { n: 1 });
    await send('rental.state_changed', { n: 2 });
    await send('user.deleted', { bad: true });
    await until(() => seen.length === 2);
    expect(seen).toEqual(['1', '2']);
    await until(async () => (await ch.checkQueue(DLQ)).messageCount === 1);
  }, 60_000);

  it('comes back by itself when its queue is made again or its rights are written again', async () => {
    await makeQueues();
    const c = listen();
    await until(() => c.connected());
    await ch.deleteQueue(Q);
    await until(() => !c.connected());
    await makeQueues();
    await until(() => c.connected());
    ctl('close_all_user_connections', 'rental-service', 'test');
    await until(() => !c.connected());
    await until(() => c.connected());
    await send('user.deleted', { n: 3 });
    await until(() => seen.length === 1);
  }, 90_000);

  it('sends its own event and no other', async () => {
    await ch.assertQueue('spy', { durable: true });
    await ch.bindQueue('spy', X, '#');
    const p = createAmqpPublisher(address('rental-service'), X);
    await p.publish('rental.lifecycle_changed', envelope('rental.lifecycle_changed'));
    await expect(p.publish('token.earned', envelope('token.earned'))).rejects.toThrow();
    await p.publish('rental.lifecycle_changed', envelope('rental.lifecycle_changed')); // usable again after a refusal
    await p.close();
    expect((await ch.checkQueue('spy')).messageCount).toBe(2);
    await ch.deleteQueue('spy');
  }, 30_000);

  it('making queues itself is refused with these rights, and gives the same queues on a laptop', async () => {
    const c = listen('rental-service', true);
    await sleep(2000);
    expect([c.connected(), queues()]).toEqual([false, []]);
    await c.stop();
    const own = listen('operator', true);
    await until(() => own.connected());
    await makeQueues(); // other settings would be an error here
    await send('user.deleted', { n: 4 });
    await until(() => seen.length === 1);
  }, 60_000);
});
