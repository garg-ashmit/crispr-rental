import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Q } from '../db.js';
import { tx } from '../db.js';
import { HttpProblem } from '../problem.js';
import { type Scanner, ScannerDown, type Verdict } from '../storage/scan.js';
import { type FileStore, TooLargeError } from '../storage/store.js';
import { type Core, type Rental, DAY_MS, UUID, audit } from './types.js';

export const POSTER_BYTES = 2 * 1024 * 1024;
export const FILES_BYTES = 200 * 1024 * 1024;
export const MAX_FILES = 4;
const PER_DAY = 10;
sharp.concurrency(1);
sharp.cache(false);

export interface ListingInput {
  title: string; description: string; category: string; players: string; systems: string; how_to_run: string; source_url: string;
}
export interface ListingFile { id: string; name: string; bytes: number; state: 'waiting' | 'ok' | 'infected' }
export interface ListingVersion extends ListingInput {
  id: string; listing_id: string; state: 'draft' | 'review' | 'published' | 'refused' | 'replaced'; reason: string; has_poster: boolean; decided_at: Date | null; created_at: Date;
  rental_id: string; owner_sub: string; kind: 'website' | 'game'; label: string; maker: string; files: ListingFile[];
}
export interface Stored { name: string; bytes: number; key: string }

const bad = (detail: string) => new HttpProblem(400, 'invalid_request', 'Please check the listing', detail);
const HTTPS = /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d{1,5})?(\/[^\s"'<>\\]*)?$/i;

/** The words of a listing. They are only ever shown as text. */
export function parseListing(kind: 'website' | 'game', f: Record<string, unknown>): ListingInput {
  const line = (k: string, name: string, max: number, min = 0) => {
    // eslint-disable-next-line no-control-regex
    const v = (typeof f[k] === 'string' ? f[k] : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '').trim();
    if (v.length < min) throw bad(`${name} is required.`);
    if (v.length > max) throw bad(`${name} can have at most ${max} characters.`);
    return v;
  };
  const single = (v: string) => v.replace(/\s+/g, ' ');
  const source = line('l_repo', 'The source code address', 300);
  if (source && !HTTPS.test(source)) throw bad('The source code address must begin with https.');
  const game = kind === 'game';
  return {
    title: single(line('l_title', 'A title', 60, 2)), description: line('l_desc', 'A description', 400, 10), source_url: source,
    category: game ? '' : single(line('l_cat', 'The category', 40)), players: game ? single(line('l_players', 'The number of players', 40, 1)) : '',
    systems: game ? single(line('l_systems', 'The supported systems', 60)) : '', how_to_run: game ? line('l_how', 'The instructions', 1500) : '',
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

const VERSION = `SELECT v.id, v.seq, v.listing_id, v.title, v.description, v.category, v.players, v.systems, v.how_to_run, v.source_url, v.state, v.reason, v.poster IS NOT NULL AS has_poster, v.decided_at, v.created_at,
  l.rental_id, l.owner_sub, l.kind, r.label,
  CASE WHEN p.sub IS NULL THEN 'A student' WHEN p.real_name IS NULL OR lower(p.real_name) = lower(p.stage_name) THEN p.stage_name ELSE p.stage_name || ' (' || p.real_name || ')' END AS maker,
  coalesce((SELECT json_agg(json_build_object('id', f.id, 'name', f.name, 'bytes', f.bytes, 'state', f.state) ORDER BY f.name) FROM listing_files f WHERE f.version_id = v.id), '[]') AS files
  FROM listing_versions v JOIN listings l ON l.id = v.listing_id JOIN rentals r ON r.id = l.rental_id LEFT JOIN people p ON p.sub = l.owner_sub`;

export class Listings {
  private uploads = 0;
  private waiting: (() => void)[] = [];
  constructor(private k: Core, private store?: FileStore, private scanner?: Scanner) {}

  /** Files need a storage and a virus scanner. Without both the form does not ask for them. */
  get files(): boolean {
    return !!this.store && !!this.scanner;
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

  // ------------------------------------------------------------------------------------------------------------------ writing
  /** One game file, streamed into the storage. At most two at a time; others wait their turn. */
  async storeFile(sub: string, rawName: string, body: AsyncIterable<Buffer>, left: number): Promise<Stored> {
    if (!this.store || !this.files) throw bad('Game files cannot be uploaded at the moment.');
    const name = (rawName.split(/[/\\]/).pop() ?? '').replace(/[^A-Za-z0-9._ -]/g, '_').slice(-100);
    if (!/^[A-Za-z0-9].*\.zip$/i.test(name)) throw bad('Game files must be ZIP archives.');
    if (this.uploads >= 2) await new Promise<void>((ok) => this.waiting.push(ok));
    this.uploads++;
    const key = `${this.k.s.envName}/listings/${sub}/${randomUUID()}.zip`;
    try {
      let first = true;
      const checked = async function* (): AsyncGenerator<Buffer> {
        for await (const c of body) {
          if (first && !(c[0] === 0x50 && c[1] === 0x4b)) throw bad(`${name} is not a ZIP archive.`);
          first = false;
          yield c;
        }
        if (first) throw bad(`${name} is empty.`);
      };
      return { name, key, bytes: await this.store.put(key, checked(), left) };
    } catch (e) {
      if (e instanceof TooLargeError) throw new HttpProblem(413, 'too_large', 'The files are too large', 'Game files can have 200 MB in total.');
      throw e;
    } finally {
      this.uploads--;
      this.waiting.shift()?.();
    }
  }

  /** Files that were stored although nothing came of the form. */
  async discard(files: Stored[]): Promise<void> {
    for (const f of files) await this.k.pool.query('INSERT INTO listing_trash (object_key) VALUES ($1) ON CONFLICT DO NOTHING', [f.key]);
  }

  /** Checked before anything is ordered or uploaded, so that a wrong form costs nothing. */
  async mayWrite(sub: string): Promise<void> {
    const n = (await this.k.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE l.owner_sub = $1 AND v.created_at > $2', [sub, new Date(this.k.now().getTime() - DAY_MS)])).rows[0]!.n;
    if (n >= PER_DAY) throw new HttpProblem(429, 'rate_limited', 'Too many changes', `A listing can be changed ${PER_DAY} times a day.`);
  }

  /** A new version. Without a new picture or new files it keeps the ones it had. The published version stays until this one is approved. */
  async save(sub: string, r: Rental, input: ListingInput, o: { poster?: Buffer; files?: Stored[]; dropFiles?: boolean }): Promise<string> {
    if (r.kind !== 'website' && r.kind !== 'game') throw new HttpProblem(404, 'not_offered', 'Not offered for this kind of rental');
    await this.mayWrite(sub);
    const files = o.files ?? [];
    return tx(this.k.lockPool, async (c) => {
      const now = this.k.now();
      const l = (await c.query<{ id: string }>(
        `INSERT INTO listings (rental_id, owner_sub, kind, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (rental_id) DO UPDATE SET updated_at = $4 RETURNING id`, [r.id, sub, r.kind, now])).rows[0]!;
      const before = (await c.query<{ id: string; state: string }>(`SELECT id, state FROM listing_versions WHERE listing_id = $1 AND state <> 'replaced' ORDER BY seq DESC FOR UPDATE`, [l.id])).rows;
      const last = before[0]?.id ?? null;
      const id = randomUUID();
      // The open one goes first: only one can wait for a moderator. Its files are copied before.
      const kept = files.length || o.dropFiles || !last ? [] : (await c.query<{ name: string; bytes: string; object_key: string; state: string }>(`SELECT name, bytes, object_key, state FROM listing_files WHERE version_id = $1 AND state <> 'infected'`, [last])).rows;
      const poster = o.poster ?? (last ? (await c.query<{ poster: Buffer | null }>('SELECT poster FROM listing_versions WHERE id = $1', [last])).rows[0]?.poster ?? null : null);
      if (!poster) throw bad('A poster image is required.');
      const all = [...files.map((f) => ({ name: f.name, bytes: f.bytes, object_key: f.key, state: 'waiting' })), ...kept];
      await this.drop(c, before.filter((x) => x.state !== 'published').map((x) => x.id), all.map((f) => f.object_key));
      await c.query(
        `INSERT INTO listing_versions (id, listing_id, title, description, category, players, systems, how_to_run, source_url, poster, state, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
        [id, l.id, input.title, input.description, input.category, input.players, input.systems, input.how_to_run, input.source_url, poster, all.some((f) => f.state === 'waiting') ? 'draft' : 'review', now]);
      for (const f of all) await c.query('INSERT INTO listing_files (version_id, name, bytes, object_key, state, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)', [id, f.name, f.bytes, f.object_key, f.state, now]);
      await audit(this.k, c, sub, 'listing_sent', r.id, { version: id, files: all.length });
      return id;
    });
  }

  /** Deletes versions; objects no other version uses go to the trash. */
  private async drop(c: Q, versions: string[], keep: string[] = []): Promise<void> {
    if (!versions.length) return;
    await c.query(
      `INSERT INTO listing_trash (object_key) SELECT DISTINCT f.object_key FROM listing_files f WHERE f.version_id = ANY($1) AND NOT f.object_key = ANY($2)
         AND NOT EXISTS (SELECT 1 FROM listing_files o WHERE o.object_key = f.object_key AND NOT o.version_id = ANY($1)) ON CONFLICT DO NOTHING`, [versions, keep]);
    await c.query('DELETE FROM listing_versions WHERE id = ANY($1)', [versions]);
  }

  async remove(sub: string, rentalId: string): Promise<void> {
    await tx(this.k.lockPool, async (c) => {
      const l = (await c.query<{ id: string }>('SELECT id FROM listings WHERE rental_id = $1 AND owner_sub = $2 FOR UPDATE', [rentalId, sub])).rows[0];
      if (!l) return;
      await this.drop(c, (await c.query<{ id: string }>('SELECT id FROM listing_versions WHERE listing_id = $1', [l.id])).rows.map((v) => v.id));
      await c.query('DELETE FROM listings WHERE id = $1', [l.id]);
      await audit(this.k, c, sub, 'listing_removed', rentalId);
    });
  }

  /** The service was restarted from its copy: its entry belongs to the new rental. */
  async move(c: Q, from: string, to: string): Promise<void> {
    await c.query('UPDATE listings SET rental_id = $2, updated_at = $3 WHERE rental_id = $1', [from, to, this.k.now()]);
  }

  async forget(sub: string): Promise<void> {
    for (const l of (await this.k.pool.query<{ rental_id: string }>('SELECT rental_id FROM listings WHERE owner_sub = $1', [sub])).rows) await this.remove(sub, l.rental_id);
    await this.k.pool.query('DELETE FROM people WHERE sub = $1', [sub]);
  }

  // ------------------------------------------------------------------------------------------------------------------ in the background
  /** Scans what waits, and empties the trash. A version goes to the moderators when all its files are clean. */
  async work(limit = 5): Promise<number> {
    if (!this.store) return 0;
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
        await this.k.pool.query('UPDATE listing_files SET state = $2, updated_at = $3 WHERE object_key = $1 AND state = $4', [f.object_key, verdict === 'ok' ? 'ok' : 'infected', this.k.now(), 'waiting']);
        if (verdict !== 'ok') {
          this.k.log.warn({ object: f.object_key, verdict }, 'a game file was refused by the virus scanner');
          if (verdict === 'too_large') {
            await this.k.pool.query(`UPDATE listing_versions v SET state = 'refused', reason = 'A file is too large for the virus scan. Split it into smaller archives.', updated_at = $2
              WHERE state = 'draft' AND EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.object_key = $1)`, [f.object_key, this.k.now()]);
          }
          await this.k.pool.query('INSERT INTO listing_trash (object_key) VALUES ($1) ON CONFLICT DO NOTHING', [f.object_key]);
        }
        n++;
      }
    }
    await this.k.pool.query(`UPDATE listing_versions v SET state = 'refused', reason = 'The virus scan refused a file. Check it on your computer and upload it again.', updated_at = $1
      WHERE state = 'draft' AND EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.state = 'infected')`, [this.k.now()]);
    await this.k.pool.query(`UPDATE listing_versions v SET state = 'review', updated_at = $1 WHERE state = 'draft' AND NOT EXISTS (SELECT 1 FROM listing_files f WHERE f.version_id = v.id AND f.state <> 'ok')`, [this.k.now()]);
    for (const t of (await this.k.pool.query<{ object_key: string }>('SELECT object_key FROM listing_trash ORDER BY created_at LIMIT 20')).rows) {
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

  // ------------------------------------------------------------------------------------------------------------------ review
  /** What this person may decide: never the own one. */
  async waitingFor(sub: string): Promise<ListingVersion[]> {
    return (await this.k.pool.query<ListingVersion>(`${VERSION} WHERE v.state = 'review' AND l.owner_sub <> $1 ORDER BY v.seq LIMIT 100`, [sub])).rows;
  }

  async waitingSummary(sub: string): Promise<{ waiting: number; oldest: Date | null }> {
    return (await this.k.pool.query<{ waiting: number; oldest: Date | null }>(`SELECT count(*)::int AS waiting, min(v.created_at) AS oldest FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE v.state = 'review' AND l.owner_sub <> $1`, [sub])).rows[0]!;
  }

  async decide(staff: string, id: string, approve: boolean, reasonIn: unknown): Promise<void> {
    const reason = (typeof reasonIn === 'string' ? reasonIn : '').trim();
    if (!approve && (reason.length < 5 || reason.length > 300)) throw new HttpProblem(400, 'invalid_request', 'A reason is required', 'The author sees it. 5 to 300 characters.');
    await tx(this.k.lockPool, async (c) => {
      const v = UUID.test(id) ? (await c.query<{ listing_id: string; owner_sub: string; rental_id: string }>(
        `SELECT v.listing_id, l.owner_sub, l.rental_id FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE v.id = $1 AND v.state = 'review' FOR UPDATE`, [id])).rows[0] : undefined;
      if (!v) throw new HttpProblem(409, 'not_waiting', 'This entry is not waiting any more', 'The author changed it, or somebody else decided. Reload the page.');
      if (v.owner_sub === staff) throw new HttpProblem(403, 'own_listing', 'You cannot decide about your own listing');
      const now = this.k.now();
      if (approve) {
        await this.drop(c, (await c.query<{ id: string }>(`SELECT id FROM listing_versions WHERE listing_id = $1 AND state = 'published'`, [v.listing_id])).rows.map((x) => x.id),
          (await c.query<{ object_key: string }>('SELECT object_key FROM listing_files WHERE version_id = $1', [id])).rows.map((x) => x.object_key));
      }
      await c.query('UPDATE listing_versions SET state = $2, reason = $3, decided_by = $4, decided_at = $5, updated_at = $5 WHERE id = $1', [id, approve ? 'published' : 'refused', approve ? '' : reason, staff, now]);
      await audit(this.k, c, staff, approve ? 'listing_approved' : 'listing_refused', v.rental_id, { version: id, ...(approve ? {} : { reason }) });
    });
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
