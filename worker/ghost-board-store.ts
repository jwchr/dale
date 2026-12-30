import { GHOST_AFTER_MS, type BoardSighting, type GhostBoardWindow, type GhostRollup, type GhostTrips } from './ghost-rollup';
import type { HistoryStorage } from './history-journal';
import { DATABASE_HEADROOM_BYTES } from './arrival-confidence';

/** Long enough to recount a skipped day after Stats fell behind. Rows were pruned after 9 days until Dec 25, 2026. */
export const BOARD_KEEP_MS = 30 * 86_400_000;
const OLD_KEEP_MS = 9 * 86_400_000;
/** This Worker checks in at every poll. A longer silence may have been an older Worker, which pruned after 9 days;
 *  switching Workers twice takes longer than this. */
const KEPT_GAP_MS = 5 * 60_000;
export type RebuiltBoardSpan = { from: number; to: number; complete: boolean };
type RebuildWrite = { reserve: (units: number) => boolean; checkpoint: () => void };
export const BOARD_SIGHTINGS_PER_BUNDLE = 512;
const PRUNE_PAGE = 256;
const QUERY_CAP = 20_000;
const MINUTE = 60_000;
const KEEP_WRITES = 2500;
const noBoardWrites = { write: () => {}, changed: false };
const DATABASE_CAP = DATABASE_HEADROOM_BYTES;

/** Failures within 10 minutes of each other share one span; spans live as long as board rows do, at most 50. */
const FAILURE_MERGE_MS = 10 * MINUTE;
const FAILURE_SPANS = 50;
/** A trip's board row repeats on every poll until it leaves, so only a failure from an hour before the first
 *  trip to the -10/+30 window's end can lose one. */
export const BOARD_LOOKBACK_MS = 60 * MINUTE;

/** Board index health. It rides in the Worker's saved state, which every poll already writes, so a failure costs
 *  no extra write and survives a restart (CodeRabbit, #428). since is when indexing began. */
export interface BoardIndexHealth {
  since: number; failures: [number, number][];
  /** When board rows were last lost, by whose side: Dale could not ask, read or save, or NJ Transit gave none for too
   *  long while Dale kept asking. */
  ownAt?: number; unansweredAt?: number;
  samplingSince?: number;
  /** Latest receipt, or when the watch started if the terminal has yet to answer. */
  sampledAt?: Record<string, number>;
  /** Every board row scheduled from `from` on was still here at `at`, the last check-in. */
  kept?: { from: number; at: number };
}

/** Private derived evidence. The primary key serves the replay's scheduled-time range query. */
export class GhostBoardStore {
  private ready = false;
  private nextPrune = 0;
  revision = 0;
  constructor(private storage: HistoryStorage, private reserve: (units: number, now: number, keep: number) => boolean,
    private health: BoardIndexHealth) {
    // Health saved before Dec 30, 2026 names no side.
    if (health.ownAt === undefined && health.unansweredAt === undefined && health.failures.length) health.ownAt = this.lastFailureAt;
  }

  get lastFailureAt(): number | undefined { return this.health.failures.at(-1)?.[1]; }
  get lastOwnFailureAt() { return this.health.ownAt; }
  get lastUnansweredAt() { return this.health.unansweredAt; }
  get trackedSince() { return this.health.since; }

  /** Record that a board bundle received at `at` could not be indexed, so that day's rollup says its board count
   *  may be short. `at` is the bundle's receipt time, which can be older than the last span when a delayed save
   *  fails (Neon, #428), so spans stay sorted and merged. `until` widens it to a whole outage. */
  failed(at: number, until = at) {
    this.health.ownAt = Math.max(this.health.ownAt ?? 0, at, until);
    this.lost(at, until);
  }

  private lost(at: number, until: number) {
    this.revision++;
    const spans = this.health.failures;
    spans.push([at, Math.max(at, until)]);
    spans.sort((a, b) => a[0] - b[0]);
    let merged = 0;
    for (const span of spans) {
      const previous = spans[merged - 1];
      if (previous && span[0] - previous[1] <= FAILURE_MERGE_MS) previous[1] = Math.max(previous[1], span[1]);
      else spans[merged++] = span;
    }
    spans.length = merged;
    const newest = spans.at(-1)![1];
    while (spans.length && spans[0]![1] < newest - BOARD_KEEP_MS) spans.shift();
    // Over the cap, the two oldest spans merge: wider, never lost.
    while (spans.length > FAILURE_SPANS) spans.splice(0, 2, [spans[0]![0], spans[1]![1]]);
  }

  /** Watch scheduled origin boards on the provider's roster. Reuse the bounded day-wide
   * failure spans, so a gap can make other trips in the same window partial too. */
  sampleTerminals(terminals: ReadonlySet<string>, roster: readonly string[], samples: ReadonlyMap<string, number>,
    now: number, maxGap: number) {
    this.health.samplingSince ??= now;
    const previous = this.health.sampledAt ?? {};
    const next: Record<string, number> = Object.create(null);
    for (const stop of roster) if (terminals.has(stop)) next[stop] = now;
    for (const [stop, at] of samples) if (terminals.has(stop)) next[stop] = at;
    // Keep watching a scheduled terminal that disappeared from the provider roster.
    for (const stop of Object.keys(previous)) if (terminals.has(stop)) next[stop] = previous[stop]!;
    let gapStart = Infinity, gapEnd = 0;
    for (const stop of Object.keys(next)) {
      const last = next[stop]!, at = samples.get(stop) ?? now;
      if (at - last > maxGap) {
        gapStart = Math.min(gapStart, last); gapEnd = Math.max(gapEnd, at);
        // Dale's own stop explains the wait up to then. From there on Dale asked all along and no answer came.
        if (at - Math.max(last, this.health.ownAt ?? 0) > maxGap) this.health.unansweredAt = Math.max(this.health.unansweredAt ?? 0, at);
      }
      if (samples.has(stop)) next[stop] = Math.max(last, at);
    }
    this.health.sampledAt = next;
    if (gapStart < Infinity) this.lost(gapStart, gapEnd);
  }

  /** 'partial' when indexing began too late, or failed, for any of these trips' board rows, or when a replay
   *  runs so late that some of those rows (or their failure spans) were already pruned (CodeRabbit, #428). */
  coverage(trips: GhostTrips, now: number, adjacent: GhostBoardWindow[] = [], rebuilt?: RebuiltBoardSpan): GhostRollup['boardCoverage'] {
    const times = [...Object.values(trips), ...adjacent].map(trip => trip.scheduledAt);
    if (!times.length) return 'complete';
    const from = Math.min(...times) - BOARD_LOOKBACK_MS, to = Math.max(...times) + GHOST_AFTER_MS;
    if (rebuilt?.complete && rebuilt.from >= now - BOARD_KEEP_MS && rebuilt.from <= from && rebuilt.to >= to) return 'complete';
    // No terminal watch yet (saved state from before it, or no board polling) is unknown, never complete (Neon, #428).
    const sampling = this.health.samplingSince;
    if (sampling === undefined || Math.max(this.health.since, sampling) > from || !this.keeps(from, now)) return 'partial';
    return this.health.failures.some(([start, end]) => start <= to && end >= from) ? 'partial' : 'complete';
  }

  /** No Worker has pruned board rows scheduled from `from` on. The rows themselves cannot prove it: a receipt recovered
   *  late can add some back (CodeRabbit, #555). */
  keeps(from: number, now: number) { return from >= Math.max(this.keptFrom(now), now - BOARD_KEEP_MS); }

  /** Call right before saving the Worker's state, so a restart between polls still finds it (Codex, #555). */
  checkIn(now: number) { this.health.kept = { from: this.keptFrom(now), at: now }; }

  private keptFrom(now: number) {
    const kept = this.health.kept;
    return kept && now - kept.at <= KEPT_GAP_MS ? kept.from : now - OLD_KEEP_MS;
  }

  private exists() {
    return this.ready ||= this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_ghost_board'").toArray().length > 0;
  }

  private prepare(now: number, rebuild?: RebuildWrite) {
    if (this.exists()) return true;
    if (!(rebuild ? rebuild.reserve(8) : this.reserve(8, now, KEEP_WRITES))) return false;
    this.storage.transactionSync(() => {
      // Expiry uses the primary key's leading scheduled time, so no second index is written per row.
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS dale_ghost_board (
        scheduled_at INTEGER, stop TEXT, route TEXT, bus TEXT, direction INTEGER, first_seen INTEGER NOT NULL,
        PRIMARY KEY(scheduled_at, stop, route, bus)) WITHOUT ROWID`);
    });
    return this.ready = true;
  }

  save(sightings: BoardSighting[], now: number, rebuild?: RebuildWrite): 'saved' | 'wait' | 'too-many' {
    const prepared = this.prepareSave(sightings, now, rebuild);
    if (typeof prepared === 'string') return prepared;
    if (prepared !== noBoardWrites) {
      this.storage.transactionSync(prepared.write);
      if (prepared.changed) this.committed();
    }
    return 'saved';
  }

  /** The raw-hold transaction can roll back the reservation and first-use table creation. */
  prepareLiveSave(sightings: BoardSighting[], now: number) {
    const ready = this.ready;
    try {
      const prepared = this.prepareSave(sightings, now);
      return typeof prepared === 'string' ? undefined : prepared;
    } finally { this.ready = ready; }
  }

  committed() {
    this.exists();
    this.revision++;
  }

  private prepareSave(sightings: BoardSighting[], now: number, rebuild?: RebuildWrite): { write: () => void; changed: boolean } | 'wait' | 'too-many' {
    const cutoff = now - BOARD_KEEP_MS;
    const current = sightings.filter(row => row.scheduledAt >= cutoff);
    if (!rebuild && !current.length) return noBoardWrites;
    if (!rebuild && current.length > BOARD_SIGHTINGS_PER_BUNDLE) return 'too-many';
    if (this.storage.sql.databaseSize >= DATABASE_CAP || (current.length && !this.prepare(now, rebuild))) return 'wait';
    // A rebuild supplies only rows from individually capped bundles. Deduplicate them before querying
    // the same primary keys as the live writer, keeping the first sighting and, like it, a direction learned later.
    const deduped = new Map<string, BoardSighting>();
    if (rebuild) for (const row of current) {
      const key = JSON.stringify([row.scheduledAt, row.stop, row.route, row.bus]);
      const first = deduped.get(key);
      if (!first) deduped.set(key, row);
      else if (first.direction === null && row.direction !== null) deduped.set(key, { ...first, direction: row.direction });
    }
    const rows = rebuild ? [...deduped.values()] : current;
    const fresh: BoardSighting[] = [];
    for (let start = 0; start < rows.length; start += BOARD_SIGHTINGS_PER_BUNDLE) {
      const slice = rows.slice(start, start + BOARD_SIGHTINGS_PER_BUNDLE);
      const candidates = JSON.stringify(slice.map(row => [row.scheduledAt, row.stop, row.route, row.bus, row.direction]));
      for (const row of this.storage.sql.exec(`SELECT input.key AS i FROM json_each(?) AS input
        LEFT JOIN dale_ghost_board AS old ON old.scheduled_at=json_extract(input.value,'$[0]')
          AND old.stop=json_extract(input.value,'$[1]') AND old.route=json_extract(input.value,'$[2]')
          AND old.bus=json_extract(input.value,'$[3]')
        WHERE old.scheduled_at IS NULL OR (old.direction IS NULL AND json_extract(input.value,'$[4]') IS NOT NULL) ORDER BY input.key`, candidates).toArray())
        fresh.push(slice[Number(row.i)]!);
    }
    if (!rebuild && !fresh.length) return noBoardWrites;
    if (!(rebuild ? rebuild.reserve(1 + fresh.length) : this.reserve(1 + fresh.length, now, KEEP_WRITES))) return 'wait';
    const write = () => {
      for (const row of fresh) this.storage.sql.exec(`INSERT INTO dale_ghost_board(scheduled_at, stop, route, bus, direction, first_seen)
        VALUES(?,?,?,?,?,?) ON CONFLICT(scheduled_at, stop, route, bus) DO UPDATE SET direction=excluded.direction
        WHERE dale_ghost_board.direction IS NULL AND excluded.direction IS NOT NULL`,
      row.scheduledAt, row.stop, row.route, row.bus, row.direction, row.seenAt);
      rebuild?.checkpoint();
    };
    return { write, changed: fresh.length > 0 };
  }

  prune(now: number) {
    if (now < this.nextPrune || !this.exists()) return;
    this.nextPrune = now + MINUTE;
    const cutoff = now - BOARD_KEEP_MS;
    const { n } = this.storage.sql.exec('SELECT COUNT(*) AS n FROM (SELECT 1 FROM dale_ghost_board WHERE scheduled_at<? LIMIT ?)', cutoff, PRUNE_PAGE).toArray()[0]!;
    const count = Number(n);
    if (!count || !this.reserve(1 + count, now, KEEP_WRITES)) return;
    this.storage.sql.exec(`DELETE FROM dale_ghost_board WHERE (scheduled_at,stop,route,bus) IN
      (SELECT scheduled_at,stop,route,bus FROM dale_ghost_board WHERE scheduled_at<? ORDER BY scheduled_at LIMIT ?)`, cutoff, PRUNE_PAGE);
    this.revision++;
  }

  sightings(trips: GhostTrips, now: number, adjacent: GhostBoardWindow[] = []): BoardSighting[] {
    if (!this.exists()) return [];
    let first = Infinity, last = -Infinity;
    for (const trip of [...Object.values(trips), ...adjacent]) {
      first = Math.min(first, trip.scheduledAt);
      last = Math.max(last, trip.scheduledAt);
    }
    if (first > last) return [];
    const rows = this.storage.sql.exec(`SELECT stop,route,bus,direction,scheduled_at AS scheduledAt,first_seen AS seenAt FROM dale_ghost_board
      WHERE scheduled_at BETWEEN ? AND ? ORDER BY scheduled_at,stop,route,bus LIMIT ?`,
    Math.max(first - MINUTE, now - BOARD_KEEP_MS), last + MINUTE, QUERY_CAP + 1).toArray();
    if (rows.length > QUERY_CAP) throw new Error('ghost-board-query-limit');
    // Only save() writes this table, with typed input from the board parser.
    return rows as BoardSighting[];
  }
}
