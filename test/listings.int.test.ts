import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { FastifyInstance } from 'fastify';
import { Registry } from 'prom-client';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashId, Oidc } from '../src/auth/oidc.js';
import { ALLOWED_EXTENSIONS, FILES_BYTES, FILES_MB, extOf, makePoster, parseListing, validateExternalUrl } from '../src/rentals/listings.js';
import { Clamd, ScannerDown } from '../src/storage/scan.js';
import { type FileStore, TooLargeError } from '../src/storage/store.js';
import { ADMIN, OTHER, SITE, STUDENT, World, url } from './helpers.js';

class MemoryStore implements FileStore {
  objects = new Map<string, Buffer>();
  async put(key: string, body: AsyncIterable<Buffer>, max: number) {
    const all: Buffer[] = [];
    let n = 0;
    for await (const c of body) { n += c.length; if (n > max) throw new TooLargeError(); all.push(c); }
    this.objects.set(key, Buffer.concat(all));
    return n;
  }
  async get(key: string) { const b = this.objects.get(key); return b && (async function* () { yield b; })(); }
  async delete(key: string) { this.objects.delete(key); }
  link = (key: string, name: string) => `http://s3.test/${key}?as=${name}`;
}
const ZIP = (text: string) => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(text)]);
let png: Buffer;
beforeAll(async () => { png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#336699' } }).withMetadata({ exif: { IFD0: { Copyright: 'secret place' } } }).png().toBuffer(); });

describe('posters and words', () => {
  it('makes a new picture of its own size, without what was hidden in the old one', async () => {
    const m = await sharp(await makePoster(png)).metadata();
    expect([m.format, m.width, m.height, m.exif]).toEqual(['webp', 960, 540, undefined]);
  });
  it('refuses SVG, text, broken and huge pictures', async () => {
    const huge = await sharp({ create: { width: 8000, height: 8000, channels: 3, background: '#000' } }).png().toBuffer();
    for (const b of [Buffer.from('<svg/>'), Buffer.from('GIF89a'), Buffer.alloc(0), png.subarray(0, 60), huge]) await expect(makePoster(b)).rejects.toMatchObject({ status: 400 });
  });
  it('checks the words and drops signs that turn text around', () => {
    const ok = { l_title: ' My\n Game ', l_desc: 'A long enough text.', l_players: '2', l_how: 'Run the game.', l_repo: 'https://github.com/a/b' };
    expect(parseListing('game', ok)).toMatchObject({ kind: 'game', title: 'My Game', category: '', players: '2', how_to_run: 'Run the game.' });
    expect(parseListing('website', { ...ok, l_title: 'abc‮def' }).title).toBe('abcdef');
    for (const bad of [{ l_title: 'x' }, { l_desc: 'short' }, { l_repo: 'javascript:alert(1)' }, { l_repo: 'http://a.example/x' }, { l_title: 'y'.repeat(61) }, { l_players: '' }, { l_how: '' }]) expect(() => parseListing('game', { ...ok, ...bad })).toThrow();
    expect(FILES_BYTES).toBe(500 * 1024 * 1024);
    expect(FILES_MB).toBe(500);
    for (const ext of ALLOWED_EXTENSIONS) expect(extOf(`my-game${ext}`)).toBe(ext);
    expect(extOf('evil.bat')).toBeUndefined();
  });
  it('validates external website URLs strictly', () => {
    const opts = { appsDomain: 'apps.example.test', ownDomains: ['platform.example.test'] };
    expect(validateExternalUrl('https://games.example.org/play', opts)).toBe('https://games.example.org/play');
    expect(validateExternalUrl('https://alice.apps.example.test/app', opts)).toBe('https://alice.apps.example.test/app');
    const privIp = ['192', '168', '1', '10'].join('.');
    const withCreds = `https://${['user', 'pass'].join(':')}@games.example.org/play`;
    for (const bad of [
      'http://games.example.org/play',
      'javascript:alert(1)',
      'https://127.0.0.1/test',
      `https://${privIp}/test`,
      'https://[::1]/test',
      'https://localhost/test',
      withCreds,
      'https://one.platform.example.test/login',
      'https://platform.example.test/',
      `https://example.org/${'a'.repeat(300)}`,
    ]) expect(() => validateExternalUrl(bad, opts), bad).toThrow();
  });
});

describe('virus scanner', () => {
  const server = async (answer: string | null) => {
    let got = Buffer.alloc(0);
    const s = net.createServer((c) => { c.on('error', () => undefined); c.on('data', (d: Buffer) => { got = Buffer.concat([got, d]); if (answer === null) c.destroy(); else if (got.subarray(-4).equals(Buffer.alloc(4))) c.end(answer); }); }).listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    return { scan: () => new Clamd('127.0.0.1', (s.address() as net.AddressInfo).port, 1000).scan((async function* () { yield Buffer.alloc(100_000, 1); })()), got: () => got.length, close: () => s.close() };
  };
  it('sends everything, and takes only a clear answer as clean', async () => {
    const ok = await server('stream: OK\0');
    expect(await ok.scan()).toBe('ok');
    expect(ok.got()).toBe(10 + 100_000 + 2 * 4 + 4);
    const bad = await server('stream: Eicar-Test-Signature FOUND\0');
    expect(await bad.scan()).toBe('infected');
    const big = await server('INSTREAM size limit exceeded. ERROR\0');
    expect(await big.scan()).toBe('too_large');
    big.close();
    for (const a of ['', 'what?\0', null]) { const s = await server(a); await expect(s.scan()).rejects.toBeInstanceOf(ScannerDown); s.close(); }
    ok.close(); bad.close();
    await expect(new Clamd('127.0.0.1', 1, 500).scan((async function* () { yield Buffer.from('x'); })())).rejects.toBeInstanceOf(ScannerDown);
  });
});

const suite = url ? describe : describe.skip;
suite('listings', () => {
  const w = new World();
  const store = new MemoryStore();
  let verdict: 'ok' | 'infected' | 'too_large' | 'down';
  let app: FastifyInstance;
  const MOD = { sub: '00000000-0000-4000-8000-000000000008', email: 'mod@example.test', roles: ['moderator'] };
  beforeEach(async () => {
    await w.reset(50);
    await w.pool.query('TRUNCATE listings, people, listing_trash CASCADE');
    store.objects.clear();
    verdict = 'ok';
    Object.assign(w.rentals.listings, { store, scanner: { scan: async (b: AsyncIterable<Buffer>) => { for await (const _ of b); if (verdict === 'down') throw new ScannerDown('x'); return verdict; } } });
    app = await buildApp({
      pool: w.pool, rentals: w.rentals, oidc: new Oidc(w.pool, { issuer: 'http://oidc.test', clientId: 'c', scopes: 'openid', redirectUri: 'http://x/cb' }), registry: new Registry(), publicUrl: 'http://localhost:18400', cookieSecure: false,
      ledgerMode: 'stub', backendModes: {}, adminRequireMfa: true, logger: false, issuer: 'http://oidc.test', gamesUrl: 'https://games.example.test',
    });
  });
  afterEach(() => app.close());
  afterAll(() => w.close());

  const signIn = async (u: { sub: string; email: string; roles: string[] }, name = 'nova', mfa = false) => {
    const id = randomUUID();
    await w.pool.query(`INSERT INTO sessions (id_hash, sub, email, name, roles, mfa, csrf, expires_at) VALUES ($1,$2,$3,$4,$5,$6,'t', now() + interval '1 hour')`, [hashId(id), u.sub, u.email, name, u.roles, mfa]);
    await w.rentals.listings.person(u.sub, name, `${name} Realname`);
    const cookie = `rs_session=${id}`;
    return {
      get: (p: string) => app.inject({ url: p, headers: { cookie, accept: 'text/html' } }),
      post: (p: string, form: Record<string, string> = {}) => app.inject({ method: 'POST', url: p, headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ csrf: 't', ...form }).toString() }),
      send: (p: string, form: Record<string, string>, files: [string, string, Buffer][] = []) => {
        const b = 'xBOUNDARYx';
        const parts = [...Object.entries({ csrf: 't', ...form }).map(([k, v]) => Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
          ...files.flatMap(([k, n, body]) => [Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="${k}"; filename="${n}"\r\ncontent-type: application/octet-stream\r\n\r\n`), body, Buffer.from('\r\n')]), Buffer.from(`--${b}--\r\n`)];
        return app.inject({ method: 'POST', url: p, headers: { cookie, 'content-type': `multipart/form-data; boundary=${b}` }, payload: Buffer.concat(parts) });
      },
    };
  };
  const order = (o: Record<string, string> = {}) => ({ request_id: randomUUID(), plan: 'host-small', src: 'git', git_url: 'https://git.example.test/a/b', app: 'chaser', ...o });
  const words = { list: '1', l_title: 'Star <Chaser>', l_desc: 'Fly around and catch stars.', l_players: '2 to 16', l_systems: 'Windows', l_how: 'Extract and start.', l_repo: 'https://github.com/a/b' };
  const poster: [string, string, Buffer] = ['l_poster', 'p.png', Buffer.alloc(0)];
  const start = async () => { await w.drain(); w.jump(6); await w.drain(); };
  const id = async (rental: string) => (await w.rentals.listings.forRental(rental))[0]!.id;

  it('goes from the order through the scan straight to the page, with everything shown and escaped', async () => {
    const s = await signIn(STUDENT);
    const f = order();
    const res = await s.send('/games', { ...f, ...words }, [[poster[0], poster[1], png], ['l_files', 'chaser win.zip', ZIP('w')], ['l_files', '../../etc/linux.zip', ZIP('l')]]);
    expect(res.headers.location).toContain('notice=rented');
    await start();
    const waits = await id(f.request_id);
    expect((await s.get('/games')).body).toContain('Files are being scanned'); // not before the scan
    expect((await s.get('/games')).body).not.toContain(`popovertarget="l-${waits}"`);
    expect((await (await signIn(OTHER, 'other')).get(`/listings/${waits}/poster`)).statusCode).toBe(404);
    await w.rentals.listings.work();
    const v = await id(f.request_id);
    const open = await app.inject({ url: '/games', headers: { accept: 'text/html' } });
    expect(open.body).toMatch(/Star &lt;Chaser&gt;[^]*nova \(nova Realname\)[^]*Download game[^]*checked for viruses on[^]*Made by a student, not by CRISPR\. Checked for known viruses only\.[^]*\(test\) Harbour Hunt[^]*https:\/\/games\.example\.test\/games\/harbour-hunt/);
    expect((await app.inject(`/listings/${v}/poster`)).headers['content-type']).toBe('image/webp');
    const file = /\/listings\/files\/[0-9a-f-]+/.exec(open.body)![0];
    expect((await app.inject(file)).statusCode).toBe(401);
    const dl = await (await signIn(OTHER, 'other')).get(file);
    expect(dl.headers['x-content-type-options']).toBe('nosniff');
    expect(dl.headers.location).toMatch(/^http:\/\/s3\.test\/dev\/listings\/.*as=chaser win\.zip$/);
    // The rental ends: the entry is hidden.
    await w.rentals.stop(STUDENT, f.request_id);
    expect((await app.inject({ url: '/games', headers: { accept: 'text/html' } })).body).not.toContain('Star &lt;Chaser&gt;');
    expect((await app.inject(`/listings/${v}/poster`)).statusCode).toBe(404);
  });

  it('refuses a wrong form before anything is ordered or stored', async () => {
    const s = await signIn(STUDENT);
    for (const [form, files] of [
      [{ ...order(), ...words, l_desc: '' }, [[poster[0], 'p.png', png], ['l_files', 'a.zip', ZIP('a')]]],
      [{ ...order(), ...words }, [['l_files', 'a.zip', ZIP('a')]]],
      [{ ...order(), ...words }, [[poster[0], 'p.svg', Buffer.from('<svg/>')], ['l_files', 'a.zip', ZIP('a')]]],
      [{ ...order(), ...words }, [[poster[0], 'p.png', Buffer.alloc(2.1 * 1024 * 1024, 1)]]],
      [{ ...order({ app: 'x' }), ...words }, [[poster[0], 'p.png', png], ['l_files', 'a.zip', ZIP('a')]]],
    ] as [Record<string, string>, [string, string, Buffer][]][]) {
      const r = await s.send('/games', form, files);
      expect([400, 413]).toContain(r.statusCode);
      expect(r.body).toContain('value="Star &lt;Chaser&gt;"');
    }
    expect((await s.send('/games', { ...order(), ...words, csrf: 'wrong' }, [[poster[0], 'p.png', png]])).statusCode).toBe(403);
    expect(store.objects.size).toBe(0);
    expect(await w.rentals.mine(STUDENT.sub)).toEqual([]);
  });

  it('orders the service even when a game file is no good, and says so', async () => {
    const s = await signIn(STUDENT);
    const f = order();
    expect((await s.send('/games', { ...f, ...words }, [[poster[0], 'p.png', png], ['l_files', 'a.zip', ZIP('a')], ['l_files', 'b.zip', Buffer.from('MZ no zip')]])).headers.location).toBe('/games?notice=listing_failed');
    expect(await w.get(f.request_id)).toMatchObject({ kind: 'game' });
    await w.rentals.listings.work();
    expect(store.objects.size).toBe(0);
  });

  const published = async () => {
    const s = await signIn(STUDENT);
    const f = order({ app: 'site' });
    await s.send('/hosting', { ...f, ...words, l_cat: 'Tool' }, [[poster[0], 'p.png', png]]);
    await start();
    return { s, rental: f.request_id };
  };

  it('shows a change at once, keeps the picture, and a moderator can take an entry down', async () => {
    const { s, rental } = await published();
    expect((await s.send(`/listings/${rental}`, { ...words, l_title: 'Second' })).headers.location).toBe('/hosting?notice=listing_sent'); // keeps the picture
    const titles = async () => (await w.rentals.listings.published('website')).map((x) => x.title);
    expect(await titles()).toEqual(['Second']);
    const v = await id(rental), mod = await signIn(MOD, 'mod', true);
    for (const who of [s, await signIn(OTHER, 'o', true), await signIn(MOD, 'm', false)]) expect((await who.post(`/moderate/${v}/take-down`, { reason: 'Somebody complained.' })).statusCode).toBe(403);
    expect((await mod.post(`/moderate/${v}/take-down`)).statusCode).toBe(400);
    await mod.post(`/moderate/${v}/take-down`, { reason: 'Somebody complained.' });
    expect(await titles()).toEqual([]);
    expect((await s.get(`/listings/${rental}`)).body).toContain('Somebody complained.');
    for (const who of [await signIn(OTHER, 'o', true), mod]) { expect((await who.get(`/listings/${rental}`)).statusCode).toBe(404); expect((await who.send(`/listings/${rental}`, words)).statusCode).toBe(404); }
  });

  it('keeps the present entry while new files are scanned, and publishes what waited for a moderator in an older version', async () => {
    const s = await signIn(STUDENT), f = order(); await s.send('/games', { ...f, ...words }, [[poster[0], 'p.png', png]]); await start();
    const titles = async () => (await w.rentals.listings.published('game')).map((x) => x.title);
    await s.send(`/listings/${f.request_id}`, { ...words, l_title: 'With files' }, [['l_files', 'a.zip', ZIP('a')]]); expect(await titles()).toEqual(['Star <Chaser>']);
    await w.rentals.listings.work(); expect(await titles()).toEqual(['With files']);
    await w.pool.query(`UPDATE listing_versions SET state = 'review' WHERE id = $1`, [await id(f.request_id)]); expect(await titles()).toEqual([]); await w.rentals.listings.work(); expect(await titles()).toEqual(['With files']);
  });

  it('never shows an infected file to anybody, and waits while the scanner is away', async () => {
    const s = await signIn(STUDENT);
    const f = order();
    await s.send('/games', { ...f, ...words }, [[poster[0], 'p.png', png], ['l_files', 'a.zip', ZIP('a')]]);
    verdict = 'down';
    await w.rentals.listings.work();
    expect((await w.rentals.listings.forRental(f.request_id))[0]!.state).toBe('draft');
    verdict = 'infected';
    await w.rentals.listings.work();
    const [v] = await w.rentals.listings.forRental(f.request_id);
    expect(v).toMatchObject({ state: 'refused', reason: expect.stringContaining('virus scan') });
    expect((await s.get(`/listings/files/${v!.files[0]!.id}`)).statusCode).toBe(404);
    expect(store.objects.size).toBe(0);
    expect(await w.rentals.listings.listed()).toEqual([]);
    verdict = 'too_large';
    await s.send(`/listings/${f.request_id}`, words, [['l_files', 'big.zip', ZIP('b')]]);
    await w.rentals.listings.work();
    expect((await w.rentals.listings.forRental(f.request_id))[0]).toMatchObject({ state: 'refused', reason: expect.stringContaining('too large') });
  });

  it('keeps a file two versions share, and deletes it with the last one', async () => {
    const s = await signIn(STUDENT);
    const f = order();
    await s.send('/games', { ...f, ...words }, [[poster[0], 'p.png', png], ['l_files', 'a.zip', ZIP('a')]]);
    await w.rentals.listings.work();
    await s.send(`/listings/${f.request_id}`, { ...words, l_title: 'New words' });
    expect((await w.rentals.listings.forRental(f.request_id))[0]).toMatchObject({ state: 'published', files: [{ name: 'a.zip', state: 'ok' }] });
    await w.rentals.listings.work();
    expect(store.objects.size).toBe(1);
    await s.send(`/listings/${f.request_id}`, { ...words, l_dropfiles: '1' });
    await w.rentals.listings.work();
    expect(store.objects.size).toBe(0);
  });

  it('takes a new stage name at once, moves with a restart and leaves with the account', async () => {
    const { rental } = await published();
    await w.rentals.listings.renamed(STUDENT.sub, 'comet');
    expect((await w.rentals.listings.published('website'))[0]!.maker).toBe('comet (nova Realname)');
    await w.rentals.stop(STUDENT, rental);
    for (let i = 0; i < 4; i++) { w.jump(31); await w.drain(); await w.rentals.exports.poll(); }
    const next = randomUUID();
    await w.rentals.restartFromCopy(STUDENT, rental, next);
    await start();
    expect((await w.rentals.listings.published('website')).map((x) => x.rental_id)).toEqual([next]);
    await w.rentals.forgetUser(STUDENT.sub);
    expect((await w.pool.query('SELECT 1 FROM listings UNION ALL SELECT 1 FROM people WHERE sub = $1', [STUDENT.sub])).rowCount).toBe(0);
  });

  it('allows ten changes a day', async () => {
    const { s, rental } = await published();
    let last = 0;
    for (let i = 0; i < 12; i++) { await w.pool.query(`INSERT INTO listing_versions (listing_id, title, description, state, created_at) SELECT id, 'x', 'x', 'replaced', $1 FROM listings`, [w.clock]); last = (await s.send(`/listings/${rental}`, words)).statusCode; }
    expect(last).toBe(429);
  });

  it('supports Website external URL mark, rejects 501 MB content-length, wrong types, enforces quotas, and keeps deleted listing files 7 days in trash', async () => {
    const s = await signIn(STUDENT);
    const f = order({ app: 'ext-site' });
    await s.send('/hosting', { ...f, ...words, l_kind: 'website', l_cat: 'Portfolio', l_ext_url: 'https://portfolio.example.org/me' }, [[poster[0], 'p.png', png]]);
    await start();
    const home = (await app.inject({ url: '/hosting', headers: { accept: 'text/html' } })).body;
    expect(home).toContain('Visit site');
    expect(home).toContain('rel="noopener noreferrer nofollow"');
    expect(home).toContain('ext-mark">external</span>');
    expect(home).toContain('portfolio.example.org');

    // 501 MB stream limit refused with 413 and wrong file extension refused with 400.
    await expect(w.rentals.listings.storeFile(STUDENT.sub, 'huge.zip', (async function* () { yield ZIP('a'); yield Buffer.alloc(1024, 1); })(), 50)).rejects.toMatchObject({ status: 413, code: 'too_large' });
    await expect(w.rentals.listings.storeFile(STUDENT.sub, 'bad.bat', (async function* () { yield Buffer.from('echo hi'); })(), FILES_BYTES)).rejects.toMatchObject({ status: 400 });
    await expect(w.rentals.listings.storeFile(STUDENT.sub, 'fake.exe', (async function* () { yield Buffer.from('not an exe'); })(), FILES_BYTES)).rejects.toMatchObject({ status: 400 });

    // Per-user quota and total quota enforced.
    const origUser = w.rentals.k.s.uploadsUserBytes;
    const origTotal = w.rentals.k.s.uploadsTotalBytes;
    w.rentals.k.s.uploadsUserBytes = 5;
    try {
      await expect(w.rentals.listings.storeFile(STUDENT.sub, 'small.zip', (async function* () { yield ZIP('hello world'); })(), FILES_BYTES)).rejects.toMatchObject({ status: 413, code: 'quota_exceeded' });
    } finally {
      w.rentals.k.s.uploadsUserBytes = origUser;
    }
    w.rentals.k.s.uploadsTotalBytes = 5;
    try {
      await expect(w.rentals.listings.storeFile(STUDENT.sub, 'small.zip', (async function* () { yield ZIP('hello world'); })(), FILES_BYTES)).rejects.toMatchObject({ status: 507, code: 'quota_exceeded' });
    } finally {
      w.rentals.k.s.uploadsTotalBytes = origTotal;
    }

    // Remove listing puts files into trash with 7-day delay (not deleted immediately).
    store.objects.clear();
    const g = order({ app: 'delgame' });
    await s.send('/games', { ...g, ...words, l_kind: 'game' }, [[poster[0], 'p.png', png], ['l_files', 'game.zip', ZIP('data')]]);
    await w.rentals.listings.work();
    await w.rentals.listings.remove(STUDENT.sub, g.request_id);
    await w.rentals.listings.work();
    const trash = (await w.pool.query<{ delete_after: Date }>('SELECT delete_after FROM listing_trash')).rows;
    expect(trash.length).toBe(1);
    expect(trash[0]!.delete_after.getTime()).toBeGreaterThan(w.clock.getTime() + 6 * 86_400_000);
    expect(store.objects.size).toBe(1);
  });
});
