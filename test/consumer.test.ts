import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startConsumer } from '../src/events/consumer.js';
import { quiet } from './helpers.js';

const connect = vi.hoisted(() => vi.fn());
vi.mock('amqplib', () => ({ default: { connect } }));

/** A broker that lets us in and then refuses the first thing we do, by closing the connection, as RabbitMQ and amqplib do. */
function refusing() {
  const c = Object.assign(new EventEmitter(), {
    createConfirmChannel: async () => ({ on: () => undefined, checkQueue: async () => { c.emit('error', new Error('403')); c.emit('close'); throw new Error('ACCESS_REFUSED'); } }),
    close: async () => { throw new Error('already closed'); },
  });
  return c;
}

beforeEach(() => { vi.useFakeTimers(); connect.mockReset(); });
afterEach(() => vi.useRealTimers());

const run = async (broker: () => Promise<unknown>, ms: number) => {
  connect.mockImplementation(broker);
  const c = startConsumer({ url: 'amqp://x', exchange: 'e', dlx: 'd', queue: 'q', pool: {} as never, handlers: {}, log: quiet });
  await vi.advanceTimersByTimeAsync(ms);
  const n = connect.mock.calls.length;
  await c.stop();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(connect.mock.calls.length).toBe(n); // stopped means stopped
  return n;
};

it('a broker that refuses us is asked less and less often, never by a growing crowd', async () => {
  expect(await run(async () => refusing(), 600_000)).toBeLessThanOrEqual(14);
});
it('the same when it cannot be reached at all', async () => {
  const n = await run(async () => { throw new Error('ECONNREFUSED'); }, 600_000);
  expect(n).toBeGreaterThan(8);
  expect(n).toBeLessThanOrEqual(14);
});
