import { createEarlierDomain, type EarlierQuery, type EarlierState } from '../src/domain/earlierBuses';
import { localYmd } from '../src/domain/time';
import type { Dataset } from '../src/domain/types';
import type { HistoryStorage, LimitReason } from './history-journal';
import { DATABASE_HEADROOM_BYTES, type SpareWrites } from './arrival-confidence';

// A full corridor weekday with GPS estimates and predictions ahead is about 4.2 MB. Allow room for
// yesterday's trips before 3 a.m. Eastern, and keep each SQLite row well below its 2 MB limit.
export const EARLIER_MAX_BYTES = 9_000_000, EARLIER_MAX_TRIPS = 6000, EARLIER_BATCHES = 24;
const PART_UNITS = 250_000;
const INTERVAL = 300_000;
export type EarlierRefusal = { reason: LimitReason | 'future-batch' | 'error'; at: number };
type Checkpoint = EarlierState & { lastSuccessAt?: number };

function splitBody(body: string): string[] {
  const parts: string[] = [];
  for (let from = 0; from < body.length;) {
    let to = from + PART_UNITS;
    const next = body.charCodeAt(to);
    if (next >= 0xDC00 && next <= 0xDFFF) to++;
    parts.push(body.slice(from, to));
    from = to;
  }
  return parts;
}

/** Private daily projection of journal evidence. Reads never fetch, fold, write or access R2. */
export class EarlierBuses {
  private nextAt = 0;
  private lastDay = '';
  private domain;
  private state?: Checkpoint | null;
  /** The list saved under the schedule before this one, held only until this schedule's first save. */
  private before?: Checkpoint;
  constructor(private storage: HistoryStorage, private ds: Dataset, private context: string,
    private refused?: (value: EarlierRefusal) => void) {
    this.domain = createEarlierDomain(ds);
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_earlier_buses (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)');
    storage.sql.exec('CREATE TABLE IF NOT EXISTS dale_earlier_buses_parts (part INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  }
  private read(): Checkpoint | undefined {
    if (this.state !== undefined) return this.state ?? undefined;
    // The single-row copy stays for a rolled-back Worker, which may save it after the parts. Keep the newer one.
    const parts = this.storage.sql.exec('SELECT body FROM dale_earlier_buses_parts ORDER BY part').toArray();
    const legacy = this.storage.sql.exec('SELECT body FROM dale_earlier_buses WHERE id=1').toArray()[0]?.body;
    const saved = [parts.map(row => row.body).join(''), legacy].filter(Boolean)
      .map(body => JSON.parse(String(body)) as Checkpoint).filter(state => state.v === 1)
      .sort((a, b) => b.checkpoint - a.checkpoint);
    this.state = saved.find(state => state.context === this.context) ?? null;
    if (!this.state) this.before = saved[0];
    return this.state ?? undefined;
  }
  /** Today's list from before a schedule switch, for the trips that run the same in the new schedule. Without it the
   * weekly switch emptied "buses that left today". Trips it cannot match are reported as a gap;
   * when none match, the list starts at this schedule's first poll and its coverage start says so. */
  private carried(today: string): Checkpoint | undefined {
    const old = this.before;
    if (!old || localYmd(old.through, this.ds.meta.timezone) !== today) return;
    const trips = this.domain.carryOver(old.trips), kept = Object.keys(trips).length;
    if (kept) return { ...old, context: this.context, trips, gap: old.gap || kept < Object.keys(old.trips).length };
  }
  answer(query: EarlierQuery, now: number) {
    const state = this.read();
    return state && localYmd(state.through, this.ds.meta.timezone) === localYmd(now, this.ds.meta.timezone)
      ? this.domain.answer(state, query, now) : undefined;
  }
  lastSuccessAt() { return this.read()?.lastSuccessAt; }
  fold(now: number, reserve: SpareWrites) {
    const today = localYmd(now, this.ds.meta.timezone);
    if (now < this.nextAt && today === this.lastDay) return;
    this.lastDay = today;
    // A new day bypasses yesterday's throttle; retry on collection ticks until today's first commit.
    this.nextAt = now + 30_000;
    const refuse = (reason: EarlierRefusal['reason']) => this.refused?.({ reason, at: now });
    try {
      const own = this.read();
      if (own && localYmd(own.through, this.ds.meta.timezone) === today) this.nextAt = now + INTERVAL;
      let next: Checkpoint;
      let state = own;
      if (state) next = { ...state, trips: structuredClone(state.trips) };
      else {
        const oldest = this.storage.sql.exec('SELECT MIN(attempt) AS a FROM dale_history_batches WHERE context_key=?', this.context).toArray()[0]?.a;
        if (oldest === null || oldest === undefined) return;
        const start = Number(oldest);
        state = this.carried(today);
        // A schedule that comes back after a rollback also reads its own polls from before the rollback.
        next = state ? { ...state, trips: structuredClone(state.trips), checkpoint: Math.min(state.checkpoint, start - 1) }
          : { v: 1, context: this.context, checkpoint: start - 1, coverageStart: start, through: start, gap: false, trips: {} };
      }
      const rows = this.storage.sql.exec('SELECT attempt,context_key,body FROM dale_history_batches WHERE attempt>? ORDER BY attempt LIMIT ?', next.checkpoint, EARLIER_BATCHES).toArray();
      if (!rows.length) return;
      for (const row of rows) {
        const attempt = Number(row.attempt);
        if (attempt > now) return refuse('future-batch');
        // Reset only as the checkpoint enters a new Eastern day, including during paged replay.
        // Keep trip evidence: yesterday's service can run past midnight today.
        if (localYmd(attempt, this.ds.meta.timezone) > localYmd(next.through, this.ds.meta.timezone)) {
          next.coverageStart = attempt;
          next.gap = false;
        } else if (attempt > next.checkpoint + 45_000) next.gap = true;
        const batch = JSON.parse(String(row.body));
        if ((batch.omissionReason && batch.omissionReason !== 'predictions-payload-limit')
          || (batch.quality && batch.quality.feedState !== 'ok')) next.gap = true;
        if (String(row.context_key) === this.context) this.domain.fold(next, batch, now, false);
        else next.gap = true;
        next.checkpoint = attempt; next.through = attempt;
      }
      // Prune once for the whole page, as of its last batch, like the overflow path below (CodeRabbit #424).
      next.trips = this.domain.prune(next.trips, next.through);
      this.domain.stamp(next.trips);
      next.lastSuccessAt = now;
      const encoder = new TextEncoder();
      let body = JSON.stringify(next);
      let bytes = encoder.encode(body).byteLength;
      if (bytes > EARLIER_MAX_BYTES) {
        refuse('payload-limit');
        // Predictions are optional. Keep the page's GPS evidence if it fits on its own.
        for (const trip of Object.values(next.trips)) trip.predictions = {};
        body = JSON.stringify(next);
        bytes = encoder.encode(body).byteLength;
      }
      if (bytes > EARLIER_MAX_BYTES || Object.keys(next.trips).length > EARLIER_MAX_TRIPS) {
        refuse('payload-limit');
        // Omit this page's derived evidence explicitly, preserving the prior bounded evidence.
        // The checkpoint must pass the page so later polls can still be folded.
        next.trips = this.domain.prune(state?.trips ?? {}, next.through); next.gap = true;
        body = JSON.stringify(next);
        bytes = encoder.encode(body).byteLength;
      }
      const size = this.storage.sql.databaseSize;
      if (bytes > EARLIER_MAX_BYTES || Object.keys(next.trips).length > EARLIER_MAX_TRIPS) return refuse('payload-limit');
      if (!Number.isSafeInteger(size) || size < 0 || size >= DATABASE_HEADROOM_BYTES) return refuse('storage-limit');
      const parts = splitBody(body);
      const stale = Number(this.storage.sql.exec('SELECT COUNT(*) AS n FROM dale_earlier_buses_parts WHERE part>=?', parts.length).toArray()[0]!.n);
      // Budget every rewritten part, each deleted row and the counter's own write.
      if (!reserve(1 + parts.length + stale, now)) return refuse('write-budget');
      this.storage.transactionSync(() => {
        for (const [part, text] of parts.entries()) {
          this.storage.sql.exec('INSERT INTO dale_earlier_buses_parts(part,body) VALUES(?,?) ON CONFLICT(part) DO UPDATE SET body=excluded.body', part, text);
        }
        this.storage.sql.exec('DELETE FROM dale_earlier_buses_parts WHERE part>=?', parts.length);
      });
      this.state = next;
      this.before = undefined;
      // At most one bounded fold per existing 30-second alarm while catching up.
      this.nextAt = now + (rows.length === EARLIER_BATCHES || localYmd(next.through, this.ds.meta.timezone) !== today ? 30_000 : INTERVAL);
    } catch { refuse('error'); }
  }
}
