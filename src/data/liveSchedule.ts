import { parseDataset } from '../domain/dataset';
import type { Dataset } from '../domain/types';
import { sha256Hex } from './sha256';

const VERSION_HEADER = 'x-dale-schedule-version';
const VERSION_TIMEOUT_MS = 3_000;

/** The version of the schedule this page last loaded, when known. */
let loadedVersion: string | undefined;

async function serverVersion(api: string, signal: AbortSignal): Promise<string | undefined> {
  const check = await fetch(api + '/v1/schedule-version', { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
  const info: unknown = check.status === 200 ? await check.json().catch((error: unknown) => {
    if (!(error instanceof SyntaxError)) throw error;
  }) : undefined;
  signal.throwIfAborted();
  const version = info && typeof info === 'object' && (info as { v?: unknown }).v === 1 ? (info as { version?: unknown }).version : undefined;
  return typeof version === 'string' && /^[0-9a-f]{64}$/.test(version) ? version : undefined;
}

/**
 * The server's schedule version when it differs from the one this page loaded; undefined when it is the same
 * or cannot be told (offline, no version known). Live bus data is matched to one schedule, so a page that
 * keeps an old schedule after the server switched gets no live data until it loads the new one.
 */
export async function newerScheduleVersion(api: string | undefined): Promise<string | undefined> {
  if (!api || !loadedVersion) return undefined;
  try {
    const version = await serverVersion(api, AbortSignal.timeout(VERSION_TIMEOUT_MS));
    return version && version !== loadedVersion ? version : undefined;
  } catch { return undefined; }
}

export const SCHEDULE_RELOAD_TRIES = 3;
/**
 * Whether to reload for this server schedule version, counting the try in `store` (the tab's session storage).
 * A reload that could not download the new schedule falls back to the saved one, so one try per version would
 * leave the tab without live buses until it is closed; a few tries, each a check apart, recover from a weak
 * connection without ever reloading over and over (Codex, #481). Without a working store: never.
 */
export function mayReloadForSchedule(store: Pick<Storage, 'getItem' | 'setItem'>, key: string, version: string): boolean {
  try {
    const [seen, count] = (store.getItem(key) ?? '').split(' ');
    const tries = seen === version ? Number(count) || 1 : 0;
    if (tries >= SCHEDULE_RELOAD_TRIES) return false;
    store.setItem(key, `${version} ${tries + 1}`);
    return true;
  } catch { return false; }
}

/** Keep only a validated static schedule offline. Live packets are never cached by this loader. */
export async function loadLiveSchedule(api: string | undefined, signal: AbortSignal): Promise<{ ds: Dataset; fromCache?: boolean; savedAt?: number; checkedAt?: number }> {
  if (!api) throw new Error('Live service not configured');
  const url = api + '/v1/schedule';
  const validate = (raw: unknown) => {
    const ds = parseDataset(raw);
    if (ds.meta.realtime?.provider !== 'njt-bus-g2') throw new Error('Incompatible live schedule');
    return ds;
  };
  let cache: Cache | undefined;
  const readSaved = async () => {
    const copy = await cache!.match(url);
    if (!copy) return undefined;
    const ds = validate(await copy.json()), at = Number(copy.headers.get('x-arriba-saved-at'));
    return { saved: { ds, ...(Number.isFinite(at) && at > 0 ? { savedAt: at } : {}) }, version: copy.headers.get(VERSION_HEADER) };
  };
  let saved: { ds: Dataset; savedAt?: number } | undefined;
  let savedVersion: string | null = null;
  try {
    cache = await caches.open('dale-live-schedule-v1');
    const copy = await readSaved();
    if (copy) { saved = copy.saved; savedVersion = copy.version; }
  } catch { /* Invalid or inaccessible saved data needs a full download. */ }

  const options = { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' } as const;
  try {
    if (saved && savedVersion) {
      // A network failure means offline: use the saved copy. A server that answers without a usable
      // version (older Worker, error page, bad JSON) is reachable, so fall through to a full download.
      const deadline = new AbortController();
      const versionSignal = AbortSignal.any([signal, deadline.signal]);
      const timer = setTimeout(() => deadline.abort(), VERSION_TIMEOUT_MS);
      try {
        const version = await serverVersion(api, versionSignal);
        if (version === savedVersion) { loadedVersion = version; return { ...saved, checkedAt: Date.now() }; }
      } finally {
        clearTimeout(timer);
      }
    }

    const response = await fetch(url, options);
    if (!response.ok) throw new Error('Schedule unavailable');
    const text = await response.text();
    signal.throwIfAborted();
    const ds = validate(JSON.parse(text));
    const checkedAt = Date.now();
    try {
      // Hash only a schedule that passed checks. Without crypto.subtle the copy is saved with no version,
      // so offline use gets this newer copy and the next online open downloads it again.
      let version: string | undefined;
      try { version = await sha256Hex(text); } catch { /* Save without a version. */ }
      loadedVersion = version;
      await cache?.put(url, new Response(text, { headers: {
        'content-type': 'application/json', 'x-arriba-saved-at': String(Date.now()), ...(version ? { [VERSION_HEADER]: version } : {}),
      } }));
    } catch { /* Offline storage is optional; the current verified data remains usable. */ }
    return { ds, checkedAt };
  } catch {
    // The caller guards obsolete loads. A timed-out network still gets the saved static schedule: the newest
    // one, since another tab may have saved a newer copy while this request waited (CodeRabbit, #423).
    const latest = cache ? await readSaved().catch(() => undefined) : undefined;
    loadedVersion = (latest ? latest.version : savedVersion) ?? undefined;
    if (latest || saved) return { ...(latest?.saved ?? saved!), fromCache: true };
    throw new Error('Live schedule unavailable');
  }
}
