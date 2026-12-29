import amqp from 'amqplib';
import type { Envelope, Publisher } from './relay.js';

/** Persistent messages with publisher confirms on a topic exchange. Reconnects lazily after a failure. declare: make the exchange here (a laptop's broker only). */
export function createAmqpPublisher(url: string, exchange: string, declare = false): Publisher {
  let conn: amqp.ChannelModel | undefined;
  let channel: amqp.ConfirmChannel | undefined;

  const reset = () => { conn = undefined; channel = undefined; };

  async function getChannel(): Promise<amqp.ConfirmChannel> {
    if (channel) return channel;
    const c = await amqp.connect(url);
    c.on('error', reset);
    c.on('close', reset);
    try {
      const ch = await c.createConfirmChannel();
      ch.on('error', () => undefined); // publish() reports it
      if (declare) await ch.assertExchange(exchange, 'topic', { durable: true });
      else await ch.checkExchange(exchange);
      conn = c;
      channel = ch;
      return ch;
    } catch (e) {
      // Nobody else knows this connection: left open, every try would add one at the broker.
      await c.close().catch(() => undefined);
      throw e;
    }
  }

  return {
    async publish(routingKey: string, envelope: Envelope) {
      try {
        const ch = await getChannel();
        ch.publish(exchange, routingKey, Buffer.from(JSON.stringify(envelope)), {
          persistent: true, contentType: 'application/json', messageId: envelope.id, type: envelope.type,
        });
        await ch.waitForConfirms();
      } catch (err) {
        const c = conn;
        reset();
        await c?.close().catch(() => undefined);
        throw err;
      }
    },
    async close() {
      const c = conn;
      reset();
      await c?.close().catch(() => undefined);
    },
  };
}
