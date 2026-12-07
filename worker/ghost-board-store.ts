import type { BoardSighting, GhostTrips } from './ghost-rollup';
import type { HistoryStorage } from './history-journal';

export const BOARD_KEEP_MS = 9 * 86_400_000;
export const BOARD_SIGHTINGS_PER_BUNDLE = 512;
const PRUNE_PAGE = 256;
const QUERY_CAP = 20_000;
const MINUTE = 60_000;
const KEEP_WRITES = 2500;
const DATABASE_CAP = 450_000_000;

/** Private derived evidence. The primary key serves the replay's scheduled-time range query. */
export class GhostBoardStore {
  private ready = false;
  private nextPrune = 0;
  lastFailureAt?: number;
  constructor(private storage: HistoryStorage, private reserve: (units: number, now: number, keep: number) => boolean) {}

  private exists() {
    return this.ready ||= this.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dale_ghost_board'").toArray().length > 0;
  }

  private prepare(now: number) {
    if (this.exists()) return true;
    if (!this.reserve(8, now, KEEP_WRITES)) return false;
    this.storage.transactionSync(() => {
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS dale_ghost_board (
        scheduled_at INTEGER, stop TEXT, route TEXT, bus TEXT, direction INTEGER, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
        PRIMARY KEY(scheduled_at, stop, route, bus)) WITHOUT ROWID`);
      this.storage.sql.exec('CREATE INDEX IF NOT EXISTS dale_ghost_board_expiry ON dale_ghost_board(last_seen)');
    });
    return this.ready = true;
  }

  save(sightings: BoardSighting[], now: number): boolean {
    const current = sightings.filter(row => row.seenAt >= now - BOARD_KEEP_MS);
    if (!current.length) return true;
    // One row, up to two expiry-index changes per update, and the budget reservation itself.
    if (current.length > BOARD_SIGHTINGS_PER_BUNDLE || this.storage.sql.databaseSize >= DATABASE_CAP
      || !this.prepare(now) || !this.reserve(1 + 3 * current.length, now, KEEP_WRITES)) return false;
    this.storage.transactionSync(() => {
      for (const row of current) this.storage.sql.exec(`INSERT INTO dale_ghost_board(scheduled_at, stop, route, bus, direction, first_seen, last_seen)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(scheduled_at, stop, route, bus) DO UPDATE SET
        direction=COALESCE(dale_ghost_board.direction,excluded.direction), first_seen=MIN(first_seen,excluded.first_seen), last_seen=MAX(last_seen,excluded.last_seen)
        WHERE excluded.first_seen < first_seen OR excluded.last_seen > last_seen OR (dale_ghost_board.direction IS NULL AND excluded.direction IS NOT NULL)`,
      row.scheduledAt, row.stop, row.route, row.bus, row.direction, row.seenAt, row.seenAt);
    });
    return true;
  }

  prune(now: number) {
    if (now < this.nextPrune || !this.exists()) return;
    this.nextPrune = now + MINUTE;
    const cutoff = now - BOARD_KEEP_MS;
    const { n } = this.storage.sql.exec('SELECT COUNT(*) AS n FROM (SELECT 1 FROM dale_ghost_board WHERE last_seen<? LIMIT ?)', cutoff, PRUNE_PAGE).toArray()[0]!;
    const count = Number(n);
    if (!count || !this.reserve(1 + 2 * count, now, KEEP_WRITES)) return;
    this.storage.sql.exec(`DELETE FROM dale_ghost_board WHERE (scheduled_at,stop,route,bus) IN
      (SELECT scheduled_at,stop,route,bus FROM dale_ghost_board WHERE last_seen<? ORDER BY last_seen LIMIT ?)`, cutoff, PRUNE_PAGE);
  }

  sightings(trips: GhostTrips, now: number): BoardSighting[] {
    if (!this.exists()) return [];
    let first = Infinity, last = -Infinity;
    for (const trip of Object.values(trips)) {
      first = Math.min(first, trip.scheduledAt);
      last = Math.max(last, trip.scheduledAt);
    }
    if (first > last) return [];
    const rows = this.storage.sql.exec(`SELECT stop,route,bus,direction,scheduled_at AS scheduledAt,last_seen AS seenAt FROM dale_ghost_board
      WHERE scheduled_at BETWEEN ? AND ? AND last_seen>=? LIMIT ?`, first - MINUTE, last + MINUTE, now - BOARD_KEEP_MS, QUERY_CAP + 1).toArray();
    if (rows.length > QUERY_CAP) throw new Error('ghost-board-query-limit');
    // Only save() writes this table, with typed input from the board parser.
    return rows as BoardSighting[];
  }
}
