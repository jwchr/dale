export const LATEST_PATH = '/v1/latest';
export const LATEST_GROUPS = ['crossings', 'incidents', 'transit-notices', 'path', 'weather'] as const;
/** Each source sends at most this many items; a full list may be missing some. */
export const LATEST_MAX_ITEMS = 100;
export type LatestGroup = typeof LATEST_GROUPS[number];
export type LatestItem = Record<string, string | number | boolean>;

export interface LatestSource {
  name: string;
  group: LatestGroup;
  agency: string;
  receivedAt?: number;
  failedAt?: number;
  lastFailure?: string;
  items: LatestItem[];
  /** Items left out to keep the response small; the page says so instead of looking empty. */
  omitted?: number;
}

export interface LatestResponse {
  v: 1;
  at: number;
  sources: LatestSource[];
  /** Items past the per-feed row cap, in addition to any omissions on individual sources. */
  omitted?: number;
}

export function agencyRssLink(value: string): string | undefined {
  if (value.length > 600) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    if (!['njtransit.com', '511nj.org'].some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return;
    if (url.href.length <= 600) return url.href;
  } catch { /* A broken agency URL is omitted. */ }
}

/** When the Port Authority posted an alert. It sends the date and the clock apart, in UTC: on Dec 28, 2026 the PATH
 * alert that opens "10:47 AM:" was stamped 15:47:58. Undefined when the item carries no such pair. */
export function alertPostedAt({ SentDate, SentTime }: LatestItem): number | undefined {
  const day = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(SentDate));
  const at = day && /^\d{2}:\d{2}:\d{2}$/.test(String(SentTime)) ? Date.parse(`${day[3]}-${day[1]}-${day[2]}T${SentTime}Z`) : NaN;
  return Number.isFinite(at) ? at : undefined;
}
