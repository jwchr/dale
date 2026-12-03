// Reads the Worker's public /v1/collection answer for the Settings "See everything we record" page.
// Pure: no fetch, no clock. Anything missing or malformed returns null, so the page says it could not read the status
// instead of showing a made-up number.

export type FeedHour = { count: number; rawBytes: number; gzipBytes: number };
export type CollectionStats = {
  hour: string; // UTC hour the per-feed numbers belong to, as the Worker sent it
  feeds: Record<string, FeedHour>;
  totalBytes: number; // archive.reservedBytes: everything saved so far
  startedAt: number; // epoch ms when collection started
  records: Record<string, { at: number; records: number }>; // newest count per feed and when it was saved
};

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function parseCollection(body: unknown): CollectionStats | null {
  const c = (body as { collection?: Record<string, unknown> } | null)?.collection;
  if (!c || typeof c !== 'object') return null;
  const raw = c.rawArchive as { hoursUTC?: unknown; records?: unknown } | undefined;
  const archive = c.archive as { reservedBytes?: unknown } | undefined;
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
  return { hour: last.hour, feeds, totalBytes: archive.reservedBytes, startedAt: c.startedAt, records };
}

/** Human size, decimal units like the Cloudflare dashboard. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(1)} TB`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes === 0) return '0 KB';
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** Bytes per hour, scaled from what the current UTC hour has saved so far (at least one minute, so a fresh hour is not divided by zero). */
export function hourlyPace(bytesThisHour: number, now: number): number {
  const d = new Date(now);
  const minutes = Math.max(1, d.getUTCMinutes() + d.getUTCSeconds() / 60);
  return bytesThisHour * 60 / minutes;
}

/** Newest save time across the given feeds, or undefined when none has one. */
export function newestSave(stats: CollectionStats, feeds: string[]): number | undefined {
  const times = feeds.map(k => stats.records[k]?.at).filter((t): t is number => t !== undefined);
  return times.length ? Math.max(...times) : undefined;
}
