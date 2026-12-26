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
