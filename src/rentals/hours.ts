import type { Q } from '../db.js';
import type { Core, Rental } from './types.js';

const DAY_MS = 86_400_000;

/** Monday 00:00 of the week `t` is in, as people in that time zone read their calendar. */
export function weekStart(t: Date, tz: string): Date {
  const parts = (x: Date) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
      .formatToParts(x).map((y) => [y.type, Number(y.value)])) as Record<string, number>;
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  };
  const local = parts(t);
  const monday = Math.floor(local / DAY_MS) * DAY_MS - ((new Date(local).getUTCDay() + 6) % 7) * DAY_MS;
  // The distance to UTC can be another one at the start of the week (summer time), so it is measured there.
  const guess = new Date(monday - (local - Math.floor(t.getTime() / 1000) * 1000));
  return new Date(guess.getTime() + (monday - parts(guess)));
}

type Counted = Pick<Rental, 'id' | 'owner_sub' | 'price_per_period' | 'weekly_hours'>;
/** Free hours belong to the person, paid ones to what was paid for. */
export const hoursScope = (r: Pick<Counted, 'id' | 'owner_sub' | 'price_per_period'>): string => (r.price_per_period ? `rental:${r.id}` : `free:${r.owner_sub}`);

/** Running time in the calendar week. The platform's own seconds count; for the minutes it has not reported yet the clock helps out. */
export class Hours {
  constructor(private k: Core) {}

  week(t = this.k.now()): Date {
    return weekStart(t, this.k.s.weekTz);
  }

  next(t = this.k.now()): Date {
    return this.week(new Date(this.week(t).getTime() + 8 * DAY_MS));
  }

  private async recorded(c: Q, scope: string, allTime = false): Promise<number> {
    if (allTime) return Number((await c.query<{ seconds: string }>('SELECT coalesce(sum(seconds), 0) AS seconds FROM running_hours WHERE scope = $1', [scope])).rows[0]?.seconds ?? 0);
    return Number((await c.query<{ seconds: string }>('SELECT seconds FROM running_hours WHERE scope = $1 AND week_start = $2', [scope, this.week()])).rows[0]?.seconds ?? 0);
  }

  /** Seconds left; undefined: not limited. Paid plans count total session hours (do not reset Monday); free plans reset every Monday. */
  async left(c: Q, r: Counted & Pick<Rental, 'state' | 'paused_at' | 'running_since' | 'backend'>): Promise<number | undefined> {
    if (!r.weekly_hours) return undefined;
    const paid = r.price_per_period > 0;
    let used = await this.recorded(c, hoursScope(r), paid);
    if ((r.state === 'active' || r.state === 'expiring') && !r.paused_at && r.running_since) {
      const until = (await c.query<{ until: Date }>('SELECT until FROM usage_cursors WHERE backend = $1', [r.backend])).rows[0]?.until;
      const from = Math.max(r.running_since.getTime(), paid ? 0 : this.week().getTime(), until?.getTime() ?? 0);
      used += Math.max(0, (this.k.now().getTime() - from) / 1000);
    }
    return Math.max(0, r.weekly_hours * 3600 - used);
  }

  /** Reset a paid rental's hours bucket when a member explicitly re-buys a new session. */
  async reset(c: Q, rentalId: string): Promise<void> {
    await c.query('DELETE FROM running_hours WHERE scope = $1', [`rental:${rentalId}`]);
  }

  /** Free hours of a person who may have no machine at the moment. */
  async freeLeft(c: Q, sub: string, weeklyHours: number): Promise<number> {
    return Math.max(0, weeklyHours * 3600 - await this.recorded(c, `free:${sub}`));
  }

  /** One report of the platform: `seconds` of running between `from` and `to`. A report across Monday midnight is split. */
  async add(c: Q, r: Pick<Counted, 'id' | 'owner_sub' | 'price_per_period'>, from: Date, to: Date, seconds: number): Promise<void> {
    if (seconds <= 0) return;
    const monday = this.week(to);
    const span = to.getTime() - from.getTime();
    const after = from >= monday ? seconds : Math.round((seconds * (to.getTime() - monday.getTime())) / span);
    for (const [week, s] of [[this.week(from), seconds - after], [monday, after]] as const) {
      if (s > 0) {
        await c.query(
          `INSERT INTO running_hours (scope, week_start, owner_sub, seconds, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
           ON CONFLICT (scope, week_start) DO UPDATE SET seconds = running_hours.seconds + $4, updated_at = $5`, [hoursScope(r), week, r.owner_sub, s, this.k.now()]);
      }
    }
  }
}
