import net from 'node:net';

/** too_large: over the scanner's own limit (StreamMaxLength in clamd.conf), so it can never be scanned there. */
export type Verdict = 'ok' | 'infected' | 'too_large';
export interface Scanner {
  scan(data: AsyncIterable<Buffer>): Promise<Verdict>;
}
/** No answer, or one we do not understand: the file waits, it is never taken as clean. */
export class ScannerDown extends Error {}

/** ClamAV over TCP (clamd, INSTREAM). The file is sent while it is read, in pieces of 64 KB. */
export class Clamd implements Scanner {
  constructor(private readonly host: string, private readonly port: number, private readonly timeoutMs = 60_000) {}

  scan(data: AsyncIterable<Buffer>): Promise<Verdict> {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      let out = '';
      let settled = false;
      const end = (f: () => void) => { if (settled) return; settled = true; s.destroy(); f(); };
      const fail = (m: string) => end(() => reject(new ScannerDown(m)));
      s.setTimeout(this.timeoutMs, () => fail('timeout'));
      // It hangs up while we still send: its answer has come before that and counts.
      s.on('error', (e) => (/size limit exceeded/i.test(out) ? end(() => resolve('too_large')) : fail(e.message)));
      s.on('close', () => fail('closed'));
      s.on('data', (d: Buffer) => { out += d.toString('utf8'); });
      s.on('end', () => {
        const a = out.replace(/\0/g, '').trim();
        if (/size limit exceeded/i.test(a)) return end(() => resolve('too_large'));
        if (/\bOK$/.test(a)) end(() => resolve('ok'));
        else if (/FOUND$/.test(a)) end(() => resolve('infected'));
        else fail(`unexpected answer: ${a.slice(0, 60)}`);
      });
      const write = (b: Buffer): Promise<void> => new Promise((ok) => { if (settled || s.write(b)) ok(); else s.once('drain', () => ok()); });
      s.on('connect', () => void (async () => {
        try {
          await write(Buffer.from('zINSTREAM\0'));
          for await (const big of data) {
            for (let i = 0; i < big.length && !settled; i += 65_536) {
              const chunk = big.subarray(i, i + 65_536);
              const len = Buffer.alloc(4);
              len.writeUInt32BE(chunk.length);
              await write(len);
              await write(chunk);
            }
            if (settled) return;
          }
          await write(Buffer.alloc(4)); // length 0: the end
        } catch (e) {
          fail((e as Error).message);
        }
      })());
    });
  }
}
