import { randomUUID } from 'node:crypto';
import net from 'node:net';
import sharp from 'sharp';
import type { Q } from '../db.js';
import { tx } from '../db.js';
import { HttpProblem } from '../problem.js';
import { type Scanner, ScannerDown, type Verdict } from '../storage/scan.js';
import { type FileStore, TooLargeError } from '../storage/store.js';
import { type Core, type Rental, DAY_MS, UUID, audit } from './types.js';

export const POSTER_BYTES = 2 * 1024 * 1024;
export const FILES_BYTES = 500 * 1024 * 1024;
export const FILES_MB = Math.round(FILES_BYTES / (1024 * 1024));
export const MAX_FILES = 4;
export const ALLOWED_EXTENSIONS = ['.zip', '.7z', '.tar.gz', '.apk', '.jar', '.exe', '.msi', '.appimage', '.love'] as const;
export const DEFAULT_USER_QUOTA_BYTES = 1024 ** 3; // 1 GiB per person
export const DEFAULT_TOTAL_QUOTA_BYTES = 40 * 1024 ** 3; // 40 GiB total
export const TRASH_KEEP_DAYS = 7;
const PER_DAY = 10;
sharp.concurrency(1);
sharp.cache(false);

export interface ListingInput {
  kind: 'website' | 'game';
  title: string; description: string; category: string; players: string; systems: string; how_to_run: string; source_url: string;
  external_url: string; server_address: string;
}
export interface ListingFile { id: string; name: string; bytes: number; state: 'waiting' | 'ok' | 'infected'; scanned_at: string | null }
export interface ListingVersion extends Omit<ListingInput, 'kind'> {
  id: string; listing_id: string; state: 'draft' | 'review' | 'published' | 'refused' | 'replaced'; reason: string; has_poster: boolean; decided_at: Date | null; created_at: Date;
  rental_id: string; owner_sub: string; kind: 'website' | 'game'; label: string; maker: string; files: ListingFile[];
}
export interface Stored { name: string; bytes: number; key: string }
export interface UrlCheckOptions { appsDomain?: string; ownDomains?: string[] }

const bad = (detail: string) => new HttpProblem(400, 'invalid_request', 'Please check the listing', detail);
const HTTPS = /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d{1,5})?(\/[^\s"'<>\\]*)?$/i;

const under = (host: string, base: string) => host === base || host.endsWith(`.${base}`);

/** Validate a website's optional external URL: https only, no credentials, no IP/localhost, no own platform domain (except *.appsDomain), <= 300 chars. */
export function validateExternalUrl(raw: string, opts: UrlCheckOptions = {}): string {
  if (!raw) return '';
  if (raw.length > 300) throw bad('The external address can have at most 300 characters.');
  if (/[\s"'<>\\]/.test(raw)) throw bad('The external address contains invalid characters.');
  let u: URL;
  try { u = new URL(raw); } catch { throw bad('The external address is not a valid URL.'); }
  if (u.protocol !== 'https:') throw bad('The external address must use HTTPS.');
  if (u.username || u.password) throw bad('The external address must not contain a username or password.');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || net.isIP(host) !== 0 || /^\d+$/.test(host) || !host.includes('.')) {
    throw bad('The external address must use a domain name, not an IP address.');
  }
  const tld = host.split('.').pop() ?? '';
  if (!/^[a-z]{2,}$/.test(tld)) throw bad('The external address must use a valid domain name.');
  const apps = opts.appsDomain?.toLowerCase();
  const isStudentSite = !!apps && host.endsWith(`.${apps}`) && host !== apps;
  const isOwn = (opts.ownDomains ?? []).some((d) => d && under(host, d.toLowerCase()));
  if (isOwn && !isStudentSite) throw bad('The external address cannot point to this platform.');
  return u.toString();
}

export function extOf(name: string): (typeof ALLOWED_EXTENSIONS)[number] | undefined {
  const lower = name.toLowerCase();
  return ALLOWED_EXTENSIONS.find((ext) => lower.endsWith(ext));
}

function matchesMagic(ext: (typeof ALLOWED_EXTENSIONS)[number], buf: Buffer): boolean {
  if (ext === '.zip' || ext === '.jar' || ext === '.apk' || ext === '.love') return buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
  if (ext === '.7z') return buf.length >= 6 && buf.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]));
  if (ext === '.tar.gz') return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (ext === '.exe') return buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a;
  if (ext === '.msi') return buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  if (ext === '.appimage') return buf.length >= 4 && buf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  return false;
}

/** The words of a listing. They are only ever shown as text. */
export function parseListing(defaultKind: 'website' | 'game', f: Record<string, unknown>, urlOpts: UrlCheckOptions = {}): ListingInput {
  const line = (k: string, name: string, max: number, min = 0) => {
    // eslint-disable-next-line no-control-regex
    const v = (typeof f[k] === 'string' ? f[k] : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').trim();
    if (v.length < min) throw bad(`${name} is required.`);
    if (v.length > max) throw bad(`${name} can have at most ${max} characters.`);
    return v;
  };
  const single = (v: string) => v.replace(/\s+/g, ' ');
  const kind: 'website' | 'game' = f.l_kind === 'game' ? 'game' : f.l_kind === 'website' ? 'website' : defaultKind;
  const source = line('l_repo', 'The source code address', 300);
  if (source && !HTTPS.test(source)) throw bad('The source code address must begin with https.');
  const game = kind === 'game';
  const externalRaw = game ? '' : line('l_ext_url', 'The external address', 300);
  const external_url = externalRaw ? validateExternalUrl(externalRaw, urlOpts) : '';
  const server_address = game ? single(line('l_server', 'The server address', 200)) : '';
  return {
    kind,
    title: single(line('l_title', 'A title', 60, 2)), description: line('l_desc', 'A description', 400, 10), source_url: source,
    category: game ? '' : single(line('l_cat', 'The category', 40)),
    players: game ? single(line('l_players', 'The number of players', 40, 1)) : '',
    systems: game ? single(line('l_systems', 'The supported systems', 60)) : '',
    how_to_run: game ? line('l_how', 'How to run', 1500, 1) : '',
    external_url,
    server_address,
  };
}

/** Whatever was sent becomes a new picture of ours. Only the first bytes decide what is even looked at, so no SVG ever reaches the library. */
export async function makePoster(raw: Buffer): Promise<Buffer> {
  const png = raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpg = raw.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const webp = raw.subarray(0, 4).toString('latin1') === 'RIFF' && raw.subarray(8, 12).toString('latin1') === 'WEBP';
  if (!png && !jpg && !webp) throw bad('The poster must be a PNG, JPG or WebP picture.');
  try {
    return await sharp(raw, { limitInputPixels: 40_000_000, failOn: 'error', pages: 1 }).rotate().resize(960, 540, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
  } catch {
    throw bad('The poster could not be read. Save it again as PNG or JPG with at most 40 megapixels.');
  }
}

const VERSION = `SELECT v.id, v.seq, v.listing_id, v.title, v.description, v.category, v.players, v.systems, v.how_to_run, v.source_url, v.external_url, v.server_address, v.state, v.reason, v.poster IS NOT NULL AS has_poster, v.decided_at, v.created_at,
  l.rental_id, l.owner_sub, l.kind, r.label,
  CASE WHEN p.sub IS NULL THEN 'A student' WHEN p.real_name IS NULL OR lower(p.real_name) = lower(p.stage_name) THEN p.stage_name ELSE p.stage_name || ' (' || p.real_name || ')' END AS maker,
  coalesce((SELECT json_agg(json_build_object('id', f.id, 'name', f.name, 'bytes', f.bytes, 'state', f.state, 'scanned_at', f.scanned_at) ORDER BY f.name) FROM listing_files f WHERE f.version_id = v.id), '[]') AS files
  FROM listing_versions v JOIN listings l ON l.id = v.listing_id JOIN rentals r ON r.id = l.rental_id LEFT JOIN people p ON p.sub = l.owner_sub`;

export class Listings {
  private uploads = 0;
  private waiting: (() => void)[] = [];
  constructor(private k: Core, private store?: FileStore, private scanner?: Scanner) {}

  /** Files need a storage and a virus scanner. Without both the form does not ask for them. */
  get files(): boolean {
    return !!this.store && !!this.scanner;
  }

  get urlOptions(): UrlCheckOptions {
    return { appsDomain: this.k.s.appsDomain, ownDomains: this.k.s.ownDomains };
  }

  get userQuotaBytes(): number {
    return this.k.s.uploadsUserBytes ?? DEFAULT_USER_QUOTA_BYTES;
  }

  get totalQuotaBytes(): number {
    return this.k.s.uploadsTotalBytes ?? DEFAULT_TOTAL_QUOTA_BYTES;
  }

  // ------------------------------------------------------------------------------------------------------------------ people
  async person(sub: string, stage: string | null, real?: string | null): Promise<void> {
    if (!stage) return;
    await this.k.pool.query(
      `INSERT INTO people (sub, stage_name, real_name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
       ON CONFLICT (sub) DO UPDATE SET stage_name = $2, real_name = coalesce($3, people.real_name), updated_at = $4`, [sub, stage.slice(0, 100), real?.slice(0, 200) ?? null, this.k.now()]);
  }

  /** user.renamed: only for people we know. */
  async renamed(sub: string, stage: string): Promise<void> {
    await this.k.pool.query('UPDATE people SET stage_name = $2, updated_at = $3 WHERE sub = $1', [sub, stage.slice(0, 100), this.k.now()]);
  }

  async maker(sub: string): Promise<string> {
    const p = (await this.k.pool.query<{ stage_name: string; real_name: string | null }>('SELECT stage_name, real_name FROM people WHERE sub = $1', [sub])).rows[0];
    return !p ? 'A student' : p.real_name && p.real_name.toLowerCase() !== p.stage_name.toLowerCase() ? `${p.stage_name} (${p.real_name})` : p.stage_name;
  }

  // ------------------------------------------------------------------------------------------------------------------ reading
  /** What everybody sees: approved, and the service behind it still runs. */
  async published(kind: 'website' | 'game'): Promise<ListingVersion[]> {
    return (await this.k.pool.query<ListingVersion>(`${VERSION} WHERE v.state = 'published' AND l.kind = $1 AND r.state IN ('active', 'expiring') AND r.stop_requested_at IS NULL ORDER BY v.decided_at DESC LIMIT 200`, [kind])).rows;
  }

  /** The newest version that matters for each of the member's rentals: an open or refused one, else the published one. */
  async mine(sub: string): Promise<ListingVersion[]> {
    return (await this.k.pool.query<ListingVersion>(
      `SELECT DISTINCT ON (x.rental_id) x.* FROM (${VERSION} WHERE l.owner_sub = $1 AND v.state <> 'replaced') x ORDER BY x.rental_id, x.seq DESC`, [sub])).rows;
  }

  async forRental(rentalId: string): Promise<ListingVersion[]> {
    return (await this.k.pool.query<ListingVersion>(`${VERSION} WHERE l.rental_id = $1 AND v.state <> 'replaced' ORDER BY v.seq DESC`, [rentalId])).rows;
  }

  async version(id: string): Promise<ListingVersion | undefined> {
    return UUID.test(id) ? (await this.k.pool.query<ListingVersion>(`${VERSION} WHERE v.id = $1`, [id])).rows[0] : undefined;
  }

  private isOpen(v: ListingVersion | undefined, r: Rental | undefined): boolean {
    return v?.state === 'published' && !!r && ['active', 'expiring'].includes(r.state);
  }

  async poster(id: string, who: { sub: string; staff: boolean } | undefined, rental: (id: string) => Promise<Rental | undefined>): Promise<Buffer | undefined> {
    const v = await this.version(id);
    if (!v || !(this.isOpen(v, await rental(v.rental_id)) || (who && (who.staff || who.sub === v.owner_sub)))) return undefined;
    return (await this.k.pool.query<{ poster: Buffer | null }>('SELECT poster FROM listing_versions WHERE id = $1', [id])).rows[0]?.poster ?? undefined;
  }

  /** A download link, only for files the scanner has seen. */
  async fileLink(id: string, who: { sub: string; staff: boolean }, rental: (id: string) => Promise<Rental | undefined>): Promise<string> {
    const f = UUID.test(id) ? (await this.k.pool.query<{ version_id: string; name: string; object_key: string }>(`SELECT version_id, name, object_key FROM listing_files WHERE id = $1 AND state = 'ok'`, [id])).rows[0] : undefined;
    const v = f && await this.version(f.version_id);
    if (!f || !v || !this.store || !(this.isOpen(v, await rental(v.rental_id)) || who.staff || who.sub === v.owner_sub)) throw new HttpProblem(404, 'unknown_file', 'No such file');
    return this.store.link(f.object_key, f.name);
  }

  /** Current non-infected storage used by one person and across all listings. */
  async usage(sub: string): Promise<{ userBytes: number; totalBytes: number }> {
    const r = (await this.k.pool.query<{ user_bytes: string; total_bytes: string }>(
      `SELECT coalesce((SELECT sum(bytes) FROM (SELECT DISTINCT f.object_key, f.bytes FROM listing_files f JOIN listing_versions v ON v.id = f.version_id JOIN listings l ON l.id = v.listing_id WHERE l.owner_sub = $1 AND f.state <> 'infected') u), 0) AS user_bytes,
              coalesce((SELECT sum(bytes) FROM (SELECT DISTINCT f.object_key, f.bytes FROM listing_files f WHERE f.state <> 'infected') t), 0) AS total_bytes`,
      [sub])).rows[0]!;
    return { userBytes: Number(r.user_bytes), totalBytes: Number(r.total_bytes) };
  }

  // ------------------------------------------------------------------------------------------------------------------ writing
  /** One game file, streamed into the storage. At most two at a time; others wait their turn. */
  async storeFile(sub: string, rawName: string, body: AsyncIterable<Buffer>, left: number, alreadyBytes = 0): Promise<Stored> {
    if (!this.store || !this.files) throw bad('Game files cannot be uploaded at the moment.');
    const name = (rawName.split(/[/\\]/).pop() ?? '').replace(/[^A-Za-z0-9._ -]/g, '_').slice(-100);
    const ext = extOf(name);
    if (!ext || !/^[A-Za-z0-9]/.test(name)) {
      throw bad(`Game files must be one of: ${ALLOWED_EXTENSIONS.join(', ')}.`);
    }
    const { userBytes, totalBytes } = await this.usage(sub);
    const userLeft = Math.max(0, this.userQuotaBytes - userBytes - alreadyBytes);
    const totalLeft = Math.max(0, this.totalQuotaBytes - totalBytes - alreadyBytes);
    if (userLeft <= 0) throw new HttpProblem(413, 'quota_exceeded', 'Storage quota reached', 'You can store at most 1 GB of game files across all your listings.');
    if (totalLeft <= 0) throw new HttpProblem(507, 'quota_exceeded', 'Upload storage is full', 'The shared game upload storage limit has been reached.');
    const cap = Math.min(left, userLeft, totalLeft);
    if (this.uploads >= 2) await new Promise<void>((ok) => this.waiting.push(ok));
    this.uploads++;
    const key = `${this.k.s.envName}/listings/${sub}/${randomUUID()}${ext}`;
    try {
      let head = Buffer.alloc(0);
      let checkedMagic = false;
      let sawData = false;
      const checked = async function* (): AsyncGenerator<Buffer> {
        for await (const c of body) {
          if (!c.length) continue;
          sawData = true;
          if (!checkedMagic) {
            head = Buffer.concat([head, c]).subarray(0, 8);
            if (head.length >= 6) {
              if (!matchesMagic(ext, head)) throw bad(`${name} does not match its ${ext} file format.`);
              checkedMagic = true;
            }
          }
          yield c;
        }
        if (!sawData) throw bad(`${name} is empty.`);
        if (!checkedMagic && !matchesMagic(ext, head)) throw bad(`${name} does not match its ${ext} file format.`);
      };
      return { name, key, bytes: await this.store.put(key, checked(), cap) };
    } catch (e) {
      if (e instanceof TooLargeError) {
        if (cap < left) {
          if (userLeft <= totalLeft) throw new HttpProblem(413, 'quota_exceeded', 'Storage quota reached', 'You can store at most 1 GB of game files across all your listings.');
          throw new HttpProblem(507, 'quota_exceeded', 'Upload storage is full', 'The shared game upload storage limit has been reached.');
        }
        throw new HttpProblem(413, 'too_large', 'The files are too large', `Game files can have ${FILES_MB} MB in total.`);
      }
      throw e;
    } finally {
      this.uploads--;
      this.waiting.shift()?.();
    }
  }

  /** Files that were stored although nothing came of the form (deleted right away). */
  async discard(files: Stored[]): Promise<void> {
    for (const f of files) {
      await this.k.pool.query('INSERT INTO listing_trash (object_key, delete_after) VALUES ($1, $2) ON CONFLICT (object_key) DO UPDATE SET delete_after = LEAST(listing_trash.delete_after, $2)', [f.key, this.k.now()]);
    }
  }

  /** Checked before anything is ordered or uploaded, so that a wrong form costs nothing. */
  async mayWrite(sub: string): Promise<void> {
    const n = (await this.k.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE l.owner_sub = $1 AND v.created_at > $2', [sub, new Date(this.k.now().getTime() - DAY_MS)])).rows[0]!.n;
    if (n >= PER_DAY) throw new HttpProblem(429, 'rate_limited', 'Too many changes', `A listing can be changed ${PER_DAY} times a day.`);
  }

  /** A new version. Without a new picture or new files it keeps the ones it had. The published version stays until the files of this one are scanned. */
  async save(sub: string, r: Rental, input: ListingInput, o: { poster?: Buffer; files?: Stored[]; dropFiles?: boolean }): Promise<string> {
    if (r.kind !== 'website' && r.kind !== 'game') throw new HttpProblem(404, 'not_offered', 'Not offered for this kind of rental');
    await this.mayWrite(sub);
    const files = o.files ?? [];
    const kind = input.kind ?? r.kind;
    return tx(this.k.lockPool, async (c) => {
      const now = this.k.now();
      const l = (await c.query<{ id: string }>(
        `INSERT INTO listings (rental_id, owner_sub, kind, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (rental_id) DO UPDATE SET kind = $3, updated_at = $4 RETURNING id`, [r.id, sub, kind, now])).rows[0]!;
      const before = (await c.query<{ id: string; state: string }>(`SELECT id, state FROM listing_versions WHERE listing_id = $1 AND state <> 'replaced' ORDER BY seq DESC FOR UPDATE`, [l.id])).rows;
      const last = before[0]?.id ?? null;
      const id = randomUUID();
      // The open one goes first: only one can wait for a moderator. Its files are copied before.
      const kept = files.length || o.dropFiles || !last || kind === 'website' ? [] : (await c.query<{ name: string; bytes: string; object_key: string; state: string; scanned_at: Date | null }>(`SELECT name, bytes, object_key, state, scanned_at FROM listing_files WHERE version_id = $1 AND state <> 'infected'`, [last])).rows;
      const poster = o.poster ?? (last ? (await c.query<{ poster: Buffer | null }>('SELECT poster FROM listing_versions WHERE id = $1', [last])).rows[0]?.poster ?? null : null);
      if (!poster) throw bad('A poster image is required.');
      const all = [...files.map((f) => ({ name: f.name, bytes: f.bytes, object_key: f.key, state: 'waiting', scanned_at: null as Date | null })), ...kept];
      await this.drop(c, before.filter((x) => x.state !== 'published').map((x) => x.id), all.map((f) => f.object_key), 0);
      await c.query(
        `INSERT INTO listing_versions (id, listing_id, title, description, category, players, systems, how_to_run, source_url, external_url, server_address, poster, state, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14)`,
        [id, l.id, input.title, input.description, input.category, input.players, input.systems, input.how_to_run, input.source_url, input.external_url, input.server_address, poster, 'draft', now]);
      for (const f of all) await c.query('INSERT INTO listing_files (version_id, name, bytes, object_key, state, scanned_at, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)', [id, f.name, f.bytes, f.object_key, f.state, f.scanned_at, now]);
      await audit(this.k, c, sub, 'listing_sent', r.id, { version: id, kind, files: all.length });
      if (!all.some((f) => f.state === 'waiting')) await this.publish(c, id);
      return id;
    });
  }

  /** Everything is listed without asking anybody (owner, 2026-12-31): at once, or as soon as all its files passed the virus scan. A moderator can take it down. */
  private async publish(c: Q, id: string): Promise<void> {
    const v = (await c.query<{ listing_id: string }>(`SELECT listing_id FROM listing_versions WHERE id = $1 AND state IN ('draft', 'review') FOR UPDATE`, [id])).rows[0];
    if (!v) return;
    await this.drop(c, (await c.query<{ id: string }>(`SELECT id FROM listing_versions WHERE listing_id = $1 AND state = 'published'`, [v.listing_id])).rows.map((x) => x.id),
      (await c.query<{ object_key: string }>('SELECT object_key FROM listing_files WHERE version_id = $1', [id])).rows.map((x) => x.object_key), 0);
    await c.query(`UPDATE listing_versions SET state = 'published', reason = '', decided_by = NULL, decided_at = $2, updated_at = $2 WHERE id = $1`, [id, this.k.now()]);
  }

  /** Deletes versions; objects no other version uses go to the trash (immediately or after delayDays). */
  private async drop(c: Q, versions: string[], keep: string[] = [], delayDays = TRASH_KEEP_DAYS): Promise<void> {
    if (!versions.length) return;
    const due = new Date(this.k.now().getTime() + delayDays * DAY_MS);
    await c.query(
      `INSERT INTO listing_trash (object_key, delete_after) SELECT DISTINCT f.object_key, $3::timestamptz FROM listing_files f WHERE f.version_id = ANY($1) AND NOT f.object_key = ANY($2)
         AND NOT EXISTS (SELECT 1 FROM listing_files o WHERE o.object_key = f.object_key AND NOT o.version_id = ANY($1))
       ON CONFLICT (object_key) DO UPDATE SET delete_after = LEAST(listing_trash.delete_after, EXCLUDED.delete_after)`, [versions, keep, due]);
    await c.query('DELETE FROM listing_versions WHERE id = ANY($1)', [versions]);
  }

  async remove(sub: string, rentalId: string, delayDays = TRASH_KEEP_DAYS): Promise<void> {
    await tx(this.k.lockPool, async (c) => {
      const l = (await c.query<{ id: string }>('SELECT id FROM listings WHERE rental_id = $1 AND owner_sub = $2 FOR UPDATE', [rentalId, sub])).rows[0];
      if (!l) return;
      await this.drop(c, (await c.query<{ id: string }>('SELECT id FROM listing_versions WHERE listing_id = $1', [l.id])).rows.map((v) => v.id), [], delayDays);
      await c.query('DELETE FROM listings WHERE id = $1', [l.id]);
      await audit(this.k, c, sub, 'listing_removed', rentalId);
    });
  }

  /** The service was restarted from its copy: its entry belongs to the new rental. */
  async move(c: Q, from: string, to: string): Promise<void> {
    await c.query('UPDATE listings SET rental_id = $2, updated_at = $3 WHERE rental_id = $1', [from, to, this.k.now()]);
  }

  async forget(sub: string): Promise<void> {
    for (const l of (await this.k.pool.query<{ rental_id: string }>('SELECT rental_id FROM listings WHERE owner_sub = $1', [sub])).rows) await this.remove(sub, l.rental_id, 0);
    await this.k.pool.query('DELETE FROM people WHERE sub = $1', [sub]);
  }

  // ------------------------------------------------------------------------------------------------------------------ in the background
  /** Scans what waits, and empties the trash whose delete_after has arrived. A version is published when all its files are clean. */
  async work(limit = 5): Promise<number> {
    if (!this.store) { await this.publishReady(); return 0; }
    let n = 0;
    if (this.scanner) {
      const { rows } = await this.k.pool.query<{ object_key: string }>(`SELECT DISTINCT object_key FROM (SELECT object_key FROM listing_files WHERE state = 'waiting' ORDER BY created_at LIMIT $1) x`, [limit]);
      for (const f of rows) {
        let verdict: Verdict;
        try {
          const body = await this.store.get(f.object_key);
          verdict = body ? await this.scanner.scan(body) : 'infected';
        } catch (e) {
          this.k.log.warn({ err: (e as Error).message }, e instanceof ScannerDown ? 'virus scanner not available, files wait' : 'file not scanned, will retry');
          break;
        }
        const now = this.k.now();
        await this.k.pool.query('UPDATE listing_files SET state = $2, scanned_at = $3, updated_at = $3 WHERE object_key = $1 AND state = $4', [f.object_key, verdict === 'ok' ? 'ok' : 'infected', now, 'waiting']);
        if (verdict !== 'ok') {
          this.k.log.warn({ object: f.object_key, verdict }, 'a game file was refused by the virus scanner');
          if (verdict === 'too_large') {
            await this.k.pool.query(`UPDATE listing_versions v SET state = 'refused', reason = 'A file is too large for the virus scan. Split it into smaller archives.', updated_at = $2
              WHERE state = 'draft' AND EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.object_key = $1)`, [f.object_key, now]);
          }
          await this.k.pool.query('INSERT INTO listing_trash (object_key, delete_after) VALUES ($1, $2) ON CONFLICT (object_key) DO UPDATE SET delete_after = LEAST(listing_trash.delete_after, $2)', [f.object_key, now]);
        }
        n++;
      }
    }
    await this.k.pool.query(`UPDATE listing_versions v SET state = 'refused', reason = 'The virus scan refused a file. Check it on your computer and upload it again.', updated_at = $1
      WHERE state = 'draft' AND EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.state = 'infected')`, [this.k.now()]);
    await this.publishReady();
    for (const t of (await this.k.pool.query<{ object_key: string }>('SELECT object_key FROM listing_trash WHERE delete_after <= $1 ORDER BY delete_after, created_at LIMIT 20', [this.k.now()])).rows) {
      try {
        await this.store.delete(t.object_key);
        await this.k.pool.query('DELETE FROM listing_trash WHERE object_key = $1', [t.object_key]);
      } catch (e) {
        this.k.log.warn({ err: (e as Error).message }, 'file not deleted, will retry');
        break;
      }
    }
    return n;
  }

  /** Versions whose files are all clean, also those that waited for a moderator in an older version of this app. */
  private async publishReady(): Promise<void> {
    for (const v of (await this.k.pool.query<{ id: string }>(`SELECT id FROM listing_versions v WHERE state IN ('draft', 'review') AND NOT EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.state <> 'ok') ORDER BY seq LIMIT 50`)).rows) {
      await tx(this.k.lockPool, (c) => this.publish(c, v.id));
    }
  }

  // ------------------------------------------------------------------------------------------------------------------ moderators
  /** Everything that is visible now, for the moderator portal. */
  async listed(): Promise<ListingVersion[]> {
    return (await this.k.pool.query<ListingVersion>(`${VERSION} WHERE v.state = 'published' ORDER BY v.decided_at DESC LIMIT 200`)).rows;
  }

  /** A moderator takes a published entry down. */
  async takeDown(staff: string, id: string, reasonIn: unknown): Promise<void> {
    const reason = String(reasonIn ?? '').trim();
    if (reason.length < 5 || reason.length > 300) throw new HttpProblem(400, 'invalid_request', 'A reason is required', 'The author sees it. 5 to 300 characters.');
    const v = await this.version(id);
    if (!v || v.state !== 'published') throw new HttpProblem(404, 'unknown_listing', 'No such listing');
    await this.k.pool.query(`UPDATE listing_versions SET state = 'refused', reason = $2, decided_by = $3, decided_at = $4, updated_at = $4 WHERE id = $1 AND state = 'published'`, [id, reason, staff, this.k.now()]);
    await audit(this.k, this.k.pool, staff, 'listing_taken_down', v.rental_id, { version: id, reason });
  }
}
