import { spawn } from 'node:child_process';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { url } from './helpers.js';

const suite = url ? describe : describe.skip;

/** Docker sends SIGTERM and kills after 20 seconds. A proxy keeps connections ready on which nothing was asked yet; they must not hold the app. */
suite('stopping', () => {
  it('ends in time and with 0, also with an unused connection open', async () => {
    const port = 18477;
    const app = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: { PATH: process.env.PATH, PORT: String(port), LISTEN_HOST: '127.0.0.1', DATABASE_URL: url, OIDC_ISSUER: 'http://127.0.0.1:9/x' }, stdio: 'ignore',
    });
    const ended = new Promise<number | null>((ok) => { app.on('exit', ok); });
    try {
      for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)); i++) await sleep(200);
      const idle = net.connect(port, '127.0.0.1');
      idle.on('error', () => undefined);
      await new Promise((ok) => { idle.on('connect', ok); });
      app.kill('SIGTERM');
      expect(await Promise.race([ended, sleep(10_000, 'still there')])).toBe(0);
    } finally {
      app.kill('SIGKILL');
    }
  }, 40_000);
});
