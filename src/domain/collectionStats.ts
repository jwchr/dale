// Reads the Worker's public /v1/collection answer for the Settings "See everything we record" page.
// Pure: no fetch, no clock. Anything missing or malformed returns null, so the page says it could not read the status
// instead of showing a made-up number.

// worker/data-checks.ts; 'other' is any status this app does not know yet, shown as a problem, never as unchecked (Neon on #391).
export type FeedHealth = 'ok' | 'empty' | 'unreadable' | 'unchanged' | 'no-answer' | 'other';
const HEALTH = new Set<string>(['ok', 'empty', 'unreadable', 'unchanged', 'no-answer']);
export type FeedHour = { count: number; rawBytes: number; gzipBytes: number };
export type SavedSpan = { bytes: number; since: number }; // since: when this count starts, later than asked while the Worker's counting is young
export type CollectionStats = {
  hour: string; // UTC hour the per-feed numbers belong to, as the Worker sent it
  feeds: Record<string, FeedHour>;
  totalBytes: number; // archive.reservedBytes: storage reserved before each upload, so it can include failed uploads and unused credit
  saved: { day: SavedSpan; week: SavedSpan; month: SavedSpan } | null; // storage reserved lately; null from a Worker that does not count it yet
  startedAt: number; // epoch ms when collection started
  records: Record<string, { at: number; records: number }>; // newest count per feed and when it was saved
  checks: Record<string, FeedHealth>; // the Worker's own check of each feed (dataChecks.feeds); unknown values are left out
  checkedAt: number | null; // when the Worker last ran those checks
  flags: string[]; // the Worker's warnings about what feeds say (feed-* flags are left out: checks already carry them)
};

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

// 8.64e15 is the last moment a Date can hold; showing a later one would throw.
const span = (v: unknown): SavedSpan | null => {
  const s = v as Partial<SavedSpan> | null | undefined;
  return s && num(s.bytes) && num(s.since) && s.since <= 8.64e15 ? { bytes: s.bytes, since: s.since } : null;
};

export function parseCollection(body: unknown): CollectionStats | null {
  const c = (body as { collection?: Record<string, unknown> } | null)?.collection;
  if (!c || typeof c !== 'object') return null;
  const raw = c.rawArchive as { hoursUTC?: unknown; records?: unknown } | undefined;
  const archive = c.archive as { reservedBytes?: unknown; saved?: { day?: unknown; week?: unknown; month?: unknown } | null } | undefined;
  const hours = Array.isArray(raw?.hoursUTC) ? raw.hoursUTC : [];
  const last = hours.at(-1) as { hour?: unknown; feeds?: unknown } | undefined;
  if (!last || typeof last.hour !== 'string' || !last.feeds || typeof last.feeds !== 'object') return null;
  if (!num(archive?.reservedBytes) || !num(c.startedAt)) return null;
  const feeds: Record<string, FeedHour> = {};
  for (const [k, f] of Object.entries(last.feeds as Record<string, Partial<FeedHour>>)) {
    if (f && num(f.count) && num(f.rawBytes) && num(f.gzipBytes)) feeds[k] = { count: f.count, rawBytes: f.rawBytes, gzipBytes: f.gzipBytes };
  }
  const records: CollectionStats['records'] = {};
  if (raw?.records && typeof raw.records === 'object') {
    for (const [k, r] of Object.entries(raw.records as Record<string, { at?: unknown; records?: unknown }>)) {
      if (r && num(r.at) && num(r.records)) records[k] = { at: r.at, records: r.records };
    }
  }
  const day = span(archive.saved?.day), week = span(archive.saved?.week), month = span(archive.saved?.month);
  const dc = c.dataChecks as { at?: unknown; feeds?: unknown; flags?: unknown } | undefined;
  const checks: CollectionStats['checks'] = {};
  if (dc?.feeds && typeof dc.feeds === 'object') {
    for (const [k, h] of Object.entries(dc.feeds as Record<string, unknown>)) if (typeof h === 'string' && h) checks[k] = HEALTH.has(h) ? h as FeedHealth : 'other';
  }
  return { hour: last.hour, feeds, totalBytes: archive.reservedBytes, saved: day && week && month && { day, week, month }, startedAt: c.startedAt, records, checks, checkedAt: num(dc?.at) ? dc.at : null,
    flags: Array.isArray(dc?.flags) ? dc.flags.filter((f): f is string => typeof f === 'string' && !f.startsWith('feed-')) : [] };
}

/** Human size, decimal units like the Cloudflare dashboard. */
export function formatBytes(bytes: number): string {
  if (bytes >= 999_950_000_000) return `${(bytes / 1e12).toFixed(1)} TB`;
  if (bytes >= 999_500_000) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 999_500) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes === 0) return '0 KB';
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** UTC hour key like the Worker's ('2026-12-03T15'). */
const utcHour = (t: number) => new Date(t).toISOString().slice(0, 13);

/**
 * Bytes per hour, scaled from what the Worker's current UTC hour has saved by the moment the answer was read
 * (at least one minute, so a fresh hour is not divided by zero). Null when the Worker's newest hour is not the hour
 * of that moment (a paused or stale ledger): its bytes are not a current pace.
 */
export function hourlyPace(bytesThisHour: number, hour: string, readAt: number): number | null {
  if (hour !== utcHour(readAt)) return null;
  const d = new Date(readAt);
  const minutes = Math.max(1, d.getUTCMinutes() + d.getUTCSeconds() / 60);
  return bytesThisHour * 60 / minutes;
}

/** A feed's newest count is current only if it was saved within 5 minutes of reading (the Worker polls every 30 seconds). */
export const FRESH_MS = 5 * 60_000;
export function isFresh(savedAt: number, readAt: number): boolean {
  return readAt - savedAt <= FRESH_MS;
}
