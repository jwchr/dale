import { parseDataset } from '../domain/dataset';
import { withHolidayCorrections } from '../domain/holidayCorrections';
import { isPacked, unpackSchedule } from '../domain/packedSchedule';
import type { Dataset } from '../domain/types';
import { sha256Hex } from './sha256';

const VERSION_HEADER = 'x-dale-schedule-version';
const VERSION_TIMEOUT_MS = 3_000;
const SCHEDULE_GRACE_MS = 800;
/** A background download after the saved copy opened has its own limit: the opening timer no longer covers it (Neon, A12). */
const REFRESH_DOWNLOAD_MS = 15_000;

/** 'unsaved': a newer schedule arrived, but this phone would not keep it, so the old saved one stays on screen. */
type ScheduleRefresh = 'same' | 'offline' | 'unsaved' | { result: 'updated'; version: string };
type ScheduleLoad = { ds: Dataset; fromCache?: boolean; savedAt?: number; checkedAt?: number; refresh?: Promise<ScheduleRefresh>;
  /** The schedule on screen is current, but this phone would not keep it: the next opening needs a connection. */
  unsaved?: true };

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

/** Stop waiting on abort, including when the operation has an outstanding non-abortable step. */
async function untilAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Whether the server still has the schedule this page loaded: 'same', the server's version when it moved on, or
 * undefined when it cannot be told (offline, no version known). Live bus data is matched to one schedule, so a
 * page that keeps an old schedule after the server switched gets no live data until it loads the new one.
 */
export async function checkLoadedSchedule(api: string | undefined): Promise<'same' | { newer: string } | undefined> {
  if (!api || !loadedVersion) return undefined;
  try {
    const version = await serverVersion(api, AbortSignal.timeout(VERSION_TIMEOUT_MS));
    return !version ? undefined : version === loadedVersion ? 'same' : { newer: version };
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
export async function loadLiveSchedule(api: string | undefined, signal: AbortSignal, refreshSignal = signal): Promise<ScheduleLoad> {
  if (!api) throw new Error('Live service not configured');
  // The small answer first. The full one stays for a server without it, or an answer that did not come through whole.
  const smallUrl = api + '/v2/schedule', fullUrl = api + '/v1/schedule';
  const validate = (raw: unknown) => {
    const ds = parseDataset(raw);
    if (ds.meta.realtime?.provider !== 'njt-bus-g2') throw new Error('Incompatible live schedule');
    return withHolidayCorrections(ds);
  };
  let cache: Cache | undefined;
  const readSaved = async () => {
    // The full address holds what a build from before the small schedule saved, and that build may still open and save there: it is
    // left alone, and the newest copy that reads well is used.
    const copies = (await Promise.all([smallUrl, fullUrl].map(url => cache!.match(url)))).flatMap(copy => copy ? [{ copy, at: Number(copy.headers.get('x-arriba-saved-at')) || 0 }] : []);
    for (const { copy, at } of copies.sort((a, b) => b.at - a.at)) try {
      const body: unknown = await copy.json(), ds = validate(isPacked(body) ? unpackSchedule(body).raw : body);
      return { saved: { ds, ...(at > 0 && Number.isFinite(at) ? { savedAt: at } : {}) }, version: copy.headers.get(VERSION_HEADER) };
    } catch { /* The other copy may still read. */ }
    return undefined;
  };
  let saved: { ds: Dataset; savedAt?: number } | undefined;
  let savedVersion: string | null = null;
  try {
    cache = await caches.open('dale-live-schedule-v1');
    const copy = await readSaved();
    if (copy) { saved = copy.saved; savedVersion = copy.version; }
  } catch { /* Invalid or inaccessible saved data needs a full download. */ }

  const downloadSmall = async (signal: AbortSignal) => {
    const response = await fetch(smallUrl, { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error('Schedule unavailable');
    const text = await response.text(), { raw, version } = unpackSchedule(JSON.parse(text));
    signal.throwIfAborted();
    return { ds: validate(raw), checkedAt: Date.now(), text, version };
  };
  const downloadFull = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const response = await fetch(fullUrl, { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error('Schedule unavailable');
    const text = await response.text();
    signal.throwIfAborted();
    const ds = validate(JSON.parse(text));
    const checkedAt = Date.now();
    // Hash only a schedule that passed checks. A foreground load can use and save it even without crypto.subtle.
    const version = await sha256Hex(text).catch(() => undefined);
    signal.throwIfAborted();
    return { ds, checkedAt, text, version };
  };
  const download = async (signal: AbortSignal): Promise<{ ds: Dataset; checkedAt: number; text: string; version: string | undefined }> => {
    signal.throwIfAborted();
    return downloadSmall(signal).catch(() => downloadFull(signal));
  };
  /** False when this phone would not keep it (full, or storage blocked): the rider is told, since a later opening would miss it. */
  const save = async ({ text, version }: Pick<Awaited<ReturnType<typeof download>>, 'text' | 'version'>): Promise<boolean> => {
    if (!cache) return false;
    try {
      // Either kind goes under this one address: two tabs saving at once can never leave none (CodeRabbit, #704).
      await cache.put(smallUrl, new Response(text, { headers: {
        'content-type': 'application/json', 'x-arriba-saved-at': String(Date.now()), ...(version ? { [VERSION_HEADER]: version } : {}),
      } }));
      return true;
    } catch { return false; }
  };

  try {
    if (saved && savedVersion) {
      // A network failure means offline: use the saved copy. A server that answers without a usable
      // version (older Worker, error page, bad JSON) is reachable, so fall through to a full download.
      const deadline = new AbortController();
      const versionSignal = AbortSignal.any([refreshSignal, deadline.signal]);
      // The opening deadline only owns the version request until the saved copy is handed back.
      const abortOpening = () => deadline.abort(signal.reason);
      if (signal.aborted) abortOpening();
      else signal.addEventListener('abort', abortOpening, { once: true });
      const timer = setTimeout(() => deadline.abort(), VERSION_TIMEOUT_MS);
      const check = untilAbort(serverVersion(api, versionSignal), versionSignal).finally(() => clearTimeout(timer));
      const graceElapsed = Symbol();
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      // One timer for the version check and the download that may follow it.
      const grace = new Promise<typeof graceElapsed>(resolve => { graceTimer = setTimeout(() => resolve(graceElapsed), SCHEDULE_GRACE_MS); });
      let version;
      try {
        version = await Promise.race([check, grace]);
      } catch (error) {
        clearTimeout(graceTimer);
        throw error;
      } finally {
        signal.removeEventListener('abort', abortOpening);
      }
      if (version === savedVersion) { clearTimeout(graceTimer); loadedVersion = version; return { ...saved, checkedAt: Date.now() }; }
      // A newer version, an unusable one or no answer in time: one 800 ms allowance covers the version
      // check and the download together, then the saved schedule opens while the download goes on (Greptile, #487).
      const startDownload = () => {
        const limit = new AbortController();
        const limitTimer = setTimeout(() => limit.abort(), REFRESH_DOWNLOAD_MS);
        const downloadSignal = AbortSignal.any([refreshSignal, limit.signal]);
        return { work: untilAbort(download(downloadSignal), downloadSignal).finally(() => clearTimeout(limitTimer)) };
      };
      const finishRefresh = async (fresh: Awaited<ReturnType<typeof download>>): Promise<ScheduleRefresh> => {
        refreshSignal.throwIfAborted();
        // A schedule that passed the checks is kept even when no version could be worked out for it.
        if (!await save(fresh)) return 'unsaved';
        if (!fresh.version) return 'offline';
        return fresh.version === savedVersion ? 'same' : { result: 'updated', version: fresh.version };
      };
      const backgroundRefresh = (pending: Promise<ScheduleRefresh>): ScheduleLoad => {
        loadedVersion = savedVersion; // Keep tracking the schedule actually on screen until Dale reloads.
        // Not checked yet: marked as the saved copy until the server confirms it (Neon, A12).
        return { ...saved!, fromCache: true, refresh: untilAbort(pending, refreshSignal).catch((): ScheduleRefresh => 'offline') };
      };
      if (version === graceElapsed) {
        return backgroundRefresh(check.then(async (version): Promise<ScheduleRefresh> => {
          refreshSignal.throwIfAborted();
          if (version === savedVersion) return 'same';
          return finishRefresh(await startDownload().work);
        }));
      }
      const { work } = startDownload();
      const early = await Promise.race([work, grace]).finally(() => clearTimeout(graceTimer));
      if (early === graceElapsed) return backgroundRefresh(work.then(finishRefresh));
      loadedVersion = early.version;
      const kept = await save(early);
      return { ds: early.ds, checkedAt: early.checkedAt, ...(kept ? {} : { unsaved: true }) };
    }

    const fresh = await download(signal), { ds, checkedAt } = fresh;
    loadedVersion = fresh.version;
    const kept = await save(fresh);
    return { ds, checkedAt, ...(kept ? {} : { unsaved: true }) };
  } catch {
    // The caller guards obsolete loads. A timed-out network still gets the saved static schedule: the newest
    // one, since another tab may have saved a newer copy while this request waited (CodeRabbit, #423).
    const latest = cache ? await readSaved().catch(() => undefined) : undefined;
    loadedVersion = (latest ? latest.version : savedVersion) ?? undefined;
    if (latest || saved) return { ...(latest?.saved ?? saved!), fromCache: true };
    throw new Error('Live schedule unavailable');
  }
}
