import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkLoadedSchedule, loadLiveSchedule, mayReloadForSchedule, SCHEDULE_RELOAD_TRIES } from '../../src/data/liveSchedule';
import { packSchedule } from '../../src/domain/packedSchedule';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const api = 'https://worker.example.test';
const scheduleUrl = api + '/v1/schedule';
const smallUrl = api + '/v2/schedule';
const versionUrl = api + '/v1/schedule-version';
const savedAt = Date.parse('2026-12-05T17:00:00Z');
const now = Date.parse('2026-12-06T17:00:00Z');
const versionHeader = 'x-dale-schedule-version';
const dataset = nyDataset(2, [nyTrip('fixture-trip', [0, 5, 10])]);
dataset.stops[0]!.name = 'Estación de prueba';
const body = JSON.stringify(dataset, null, 2) + '\n';
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const version = hash(body);
const updated = { ...dataset, meta: { ...dataset.meta, builtAt: '2026-12-06T16:00:00Z' } };
const updatedBody = JSON.stringify(updated);
const updatedVersion = hash(updatedBody);

const entries = new Map<string, Response>();
const cache = {
  match: vi.fn(async (url: string) => entries.get(url)?.clone()),
  put: vi.fn(async (url: string, response: Response) => { entries.set(url, response.clone()); }),
  delete: vi.fn(async (url: string) => entries.delete(url)),
};
const open = vi.fn(async () => cache);
const fetchMock = vi.fn<typeof fetch>();
/** The small schedule: a server without it, unless a test says otherwise. */
const smallMock = vi.fn<typeof fetch>();

function seed(text = body, headers: Record<string, string> = { [versionHeader]: version }) {
  entries.set(scheduleUrl, new Response(text, { headers: { 'x-arriba-saved-at': String(savedAt), ...headers } }));
}

beforeEach(() => {
  entries.clear();
  vi.clearAllMocks();
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected request'));
  smallMock.mockReset().mockImplementation(async () => new Response('Not found', { status: 404 }));
  vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => (args[0] === smallUrl ? smallMock : fetchMock)(...args));
  vi.stubGlobal('caches', { open });
  vi.spyOn(Date, 'now').mockReturnValue(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Opening = Awaited<ReturnType<typeof loadLiveSchedule>>;

async function openAtGrace(result: Promise<Opening>, started: Promise<unknown>) {
  let opened: Opening | undefined;
  void result.then((value) => { opened = value; });
  await started;
  await vi.advanceTimersByTimeAsync(799);
  expect(opened).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(opened).toEqual({ ds: dataset, savedAt, fromCache: true, refresh: expect.any(Promise) });
  return { refresh: opened!.refresh! };
}

function delayedVersion(serverVersion: string, ms: number) {
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(() => new Promise(resolve => {
    setTimeout(() => resolve(Response.json({ v: 1, version: serverVersion })), ms);
    started();
  }));
  return waiting;
}

it.each(['headers', 'body'])('opens the saved timetable at 800 ms and times out stalled version %s at 3 seconds', async phase => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let started!: (signal: AbortSignal) => void;
  const waiting = new Promise<AbortSignal>(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(async (_url, init) => {
    const signal = init!.signal!;
    const read = () => new Promise<never>(() => { started(signal); });
    if (phase === 'headers') return read();
    const response = new Response();
    response.json = read;
    return response;
  });
  const parent = new AbortController();
  const result = loadLiveSchedule(api, parent.signal);
  const { refresh } = await openAtGrace(result, waiting);
  const versionSignal = await waiting;
  await vi.advanceTimersByTimeAsync(2_199);
  expect(versionSignal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(versionSignal.aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  await expect(refresh).resolves.toBe('offline');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl]);
});

it('confirms a matching version in the background at 2 seconds and returns checkedAt for a match within 800 ms', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const signal = new AbortController().signal;
  const slow = delayedVersion(version, 2_000);
  const { refresh } = await openAtGrace(loadLiveSchedule(api, signal), slow);
  await vi.advanceTimersByTimeAsync(1_200);
  await expect(refresh).resolves.toBe('same');

  const fast = delayedVersion(version, 799);
  const next = loadLiveSchedule(api, signal);
  await fast;
  await vi.advanceTimersByTimeAsync(799);
  expect(await next).toEqual({ ds: dataset, savedAt, checkedAt: now });
  expect(cache.put).not.toHaveBeenCalled();
});

it('saves a valid background download under the downloaded version after the opening signal is aborted', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = delayedVersion('0'.repeat(64), 2_000);
  fetchMock.mockResolvedValueOnce(new Response(updatedBody));
  const opening = new AbortController();
  const background = new AbortController();
  const { refresh } = await openAtGrace(loadLiveSchedule(api, opening.signal, background.signal), waiting);
  opening.abort();
  await vi.advanceTimersByTimeAsync(1_200);
  await expect(refresh).resolves.toEqual({ result: 'updated', version: updatedVersion });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl, scheduleUrl]);
  const saved = entries.get(smallUrl)!;
  expect(saved.headers.get(versionHeader)).toBe(updatedVersion);
  expect(await saved.clone().json()).toEqual(updated);
});

it('opens the saved timetable at 800 ms when a newer version answers fast but its download stalls (Greptile, #487)', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fetchMock.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(Response.json({ v: 1, version: updatedVersion })), 100)));
  fetchMock.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(new Response(updatedBody)), 5_000)));
  let opened: Opening | undefined;
  void loadLiveSchedule(api, new AbortController().signal).then(value => { opened = value; });
  await vi.advanceTimersByTimeAsync(799);
  expect(opened).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(opened).toEqual({ ds: dataset, savedAt, fromCache: true, refresh: expect.any(Promise) });
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(opened!.refresh).resolves.toEqual({ result: 'updated', version: updatedVersion });
  expect(await entries.get(smallUrl)!.clone().json()).toEqual(updated);
});

it('uses a newer version that answers fast and downloads within 800 ms', async () => {
  seed();
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: updatedVersion })).mockResolvedValueOnce(new Response(updatedBody));
  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, checkedAt: now });
});

it('keeps a valid background download even when it cannot be hashed (Greptile, #487)', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('No subtle crypto'));
  const waiting = delayedVersion('0'.repeat(64), 2_000);
  fetchMock.mockResolvedValueOnce(new Response(updatedBody));
  const { refresh } = await openAtGrace(loadLiveSchedule(api, new AbortController().signal), waiting);
  await vi.advanceTimersByTimeAsync(1_200);
  await expect(refresh).resolves.toBe('offline');
  const saved = entries.get(smallUrl)!;
  expect(saved.headers.get(versionHeader)).toBeNull();
  expect(await saved.clone().text()).toBe(updatedBody);
});

it('says a newer schedule could not be saved, not that the network is down, and keeps the old copy', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = delayedVersion(updatedVersion, 2_000);
  fetchMock.mockResolvedValueOnce(new Response(updatedBody));
  cache.put.mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'));
  const { refresh } = await openAtGrace(loadLiveSchedule(api, new AbortController().signal), waiting);
  await vi.advanceTimersByTimeAsync(1_200);
  await expect(refresh).resolves.toBe('unsaved');
  expect(entries.get(scheduleUrl)?.headers.get(versionHeader)).toBe(version);
});

it('uses a schedule the phone will not keep, and says it was not saved', async () => {
  const signal = new AbortController().signal, full = new DOMException('full', 'QuotaExceededError');
  // First opening, nothing saved yet.
  fetchMock.mockResolvedValueOnce(new Response(body));
  cache.put.mockRejectedValueOnce(full);
  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, checkedAt: now, unsaved: true });
  // No storage at all.
  fetchMock.mockResolvedValueOnce(new Response(body));
  open.mockRejectedValueOnce(new DOMException('blocked', 'SecurityError'));
  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, checkedAt: now, unsaved: true });
  // An older one is saved and the newer one arrives quickly.
  seed();
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: updatedVersion })).mockResolvedValueOnce(new Response(updatedBody));
  cache.put.mockRejectedValueOnce(full);
  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: updated, checkedAt: now, unsaved: true });
});

it('gives a stalled background download 15 seconds, then reports offline and keeps the old copy (Neon, A12)', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = delayedVersion(updatedVersion, 2_000);
  let downloadSignal: AbortSignal | undefined;
  fetchMock.mockImplementationOnce((_url, init) => { downloadSignal = init!.signal!; return new Promise<never>(() => {}); });
  const { refresh } = await openAtGrace(loadLiveSchedule(api, new AbortController().signal), waiting);
  let result: unknown;
  void refresh.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(1_200 + 14_999);
  expect(result).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(downloadSignal?.aborted).toBe(true);
  await expect(refresh).resolves.toBe('offline');
  expect(cache.put).not.toHaveBeenCalled();
});

it('reports offline for an invalid background download and keeps the old copy', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = delayedVersion(updatedVersion, 2_000);
  fetchMock.mockResolvedValueOnce(new Response('{}'));
  const { refresh } = await openAtGrace(loadLiveSchedule(api, new AbortController().signal), waiting);
  await vi.advanceTimersByTimeAsync(1_200);
  await expect(refresh).resolves.toBe('offline');
  expect(cache.put).not.toHaveBeenCalled();
  expect(entries.get(scheduleUrl)?.headers.get(versionHeader)).toBe(version);
});

it('reports offline and skips the write when the caller aborts during background validation', async () => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const waiting = delayedVersion(updatedVersion, 2_000);
  fetchMock.mockResolvedValueOnce(new Response(updatedBody));
  let started!: () => void;
  let finish!: (value: ArrayBuffer) => void;
  const hashing = new Promise<void>(resolve => { started = resolve; });
  vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(() => new Promise(resolve => {
    finish = resolve;
    started();
  }));
  const caller = new AbortController();
  const { refresh } = await openAtGrace(loadLiveSchedule(api, caller.signal), waiting);
  await vi.advanceTimersByTimeAsync(1_200);
  await hashing;
  caller.abort();
  await expect(refresh).resolves.toBe('offline');
  finish(new ArrayBuffer(32));
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.put).not.toHaveBeenCalled();
  expect(entries.get(scheduleUrl)?.headers.get(versionHeader)).toBe(version);
});

it('downloads and saves the exact response text and its SHA-256 on first open', async () => {
  fetchMock.mockResolvedValueOnce(new Response(body));
  const { signal } = new AbortController();

  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, checkedAt: now });
  expect(fetchMock.mock.calls).toEqual([[scheduleUrl, { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' }]]);
  expect(open).toHaveBeenCalledWith('dale-live-schedule-v1');
  const saved = entries.get(smallUrl)!;
  expect(saved.headers.get(versionHeader)).toBe(version);
  expect(saved.headers.get('x-arriba-saved-at')).toBe(String(now));
  expect(await saved.text()).toBe(body);
});

it('reuses an equal version as freshly checked without fetching the schedule or changing its saved time', async () => {
  seed();
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version }));
  const { signal } = new AbortController();

  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, checkedAt: now, savedAt });
  expect(fetchMock.mock.calls).toEqual([[versionUrl, { signal: expect.any(AbortSignal), cache: 'no-store', credentials: 'omit', redirect: 'error' }]]);
  expect(cache.put).not.toHaveBeenCalled();
});

it('downloads and replaces the copy for a different hash even with the same feed version', async () => {
  seed();
  // The version response and download may be served by different Worker deployments.
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: '0'.repeat(64) }))
    .mockResolvedValueOnce(new Response(updatedBody));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, checkedAt: now });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl, scheduleUrl]);
  const saved = entries.get(smallUrl)!;
  expect(saved.headers.get(versionHeader)).toBe(updatedVersion);
  expect(saved.headers.get('x-arriba-saved-at')).toBe(String(now));
  expect(await saved.json()).toEqual(updated);
});

it('uses the saved time and offline copy when the version check gets a network error', async () => {
  seed();
  fetchMock.mockImplementationOnce(async () => Promise.reject(new TypeError('Fetch failed')));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: dataset, fromCache: true, savedAt });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl]);
  expect(cache.put).not.toHaveBeenCalled();
});

it('returns the newest saved copy offline when another tab saved one while the version check waited', async () => {
  seed();
  fetchMock.mockImplementationOnce(async () => {
    seed(updatedBody, { [versionHeader]: updatedVersion, 'x-arriba-saved-at': String(savedAt + 60_000) });
    throw new TypeError('Fetch failed');
  });

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, fromCache: true, savedAt: savedAt + 60_000 });
  expect(cache.put).not.toHaveBeenCalled();
});

it('keeps the first saved copy offline when the second cache read fails or is invalid', async () => {
  seed();
  fetchMock.mockImplementationOnce(async () => {
    seed('{', { [versionHeader]: updatedVersion });
    throw new TypeError('Fetch failed');
  });
  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: dataset, fromCache: true, savedAt });

  seed();
  fetchMock.mockImplementationOnce(async () => {
    cache.match.mockRejectedValueOnce(new Error('Cache unavailable'));
    throw new TypeError('Fetch failed');
  });
  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: dataset, fromCache: true, savedAt });
});

const unusableAnswers = [
  ['a 404 from an older Worker', () => new Response('Not found', { status: 404 })],
  ['a 503 when the Worker cannot hash', () => new Response('Schedule version unavailable', { status: 503 })],
  ['a non-200 response', () => Response.json({ v: 1, version }, { status: 201 })],
  ['malformed JSON', () => new Response('{')],
  ['a missing version', () => Response.json({ v: 1 })],
  ['an invalid version', () => Response.json({ v: 1, version: 'unknown' })],
  ['an incompatible version response', () => Response.json({ v: 2, version })],
] as const;

it.each(unusableAnswers)('downloads the full schedule when the reachable server answers the version check with %s', async (_, respond) => {
  seed();
  fetchMock.mockImplementationOnce(async () => respond()).mockResolvedValueOnce(new Response(updatedBody));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, checkedAt: now });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl, scheduleUrl]);
  expect(entries.get(smallUrl)!.headers.get(versionHeader)).toBe(updatedVersion);
});

it.each(unusableAnswers)('keeps the saved copy offline when the version check gets %s and the full download fails', async (_, respond) => {
  seed();
  fetchMock.mockImplementationOnce(async () => respond()).mockRejectedValueOnce(new TypeError('Fetch failed'));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: dataset, fromCache: true, savedAt });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl, scheduleUrl]);
  expect(cache.put).not.toHaveBeenCalled();
});

it('uses the saved time and offline copy when the caller aborts the version check', async () => {
  seed();
  const controller = new AbortController();
  fetchMock.mockImplementationOnce(async (_url, init) => {
    controller.abort(new DOMException('Deadline', 'TimeoutError'));
    init?.signal?.throwIfAborted();
    return Response.json({ v: 1, version });
  });

  expect(await loadLiveSchedule(api, controller.signal)).toEqual({ ds: dataset, fromCache: true, savedAt });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl]);
  expect(cache.put).not.toHaveBeenCalled();
});

it.each([
  ['a legacy copy without a version', body, {}],
  ['an invalid cached schedule with a version', '{}', { [versionHeader]: version }],
] as const)('downloads the full schedule immediately for %s', async (_, cachedBody, headers) => {
  seed(cachedBody, headers);
  fetchMock.mockResolvedValueOnce(new Response(updatedBody));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, checkedAt: now });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([scheduleUrl]);
  expect(entries.get(smallUrl)?.headers.get(versionHeader)).toBe(updatedVersion);
});

it.each([
  ['malformed JSON', '{'],
  ['invalid data', '{}'],
  ['an incompatible provider', JSON.stringify({ ...updated, meta: { ...updated.meta, realtime: undefined } })],
] as const)('keeps the old copy when the new download contains %s', async (_, invalidBody) => {
  seed();
  const original = entries.get(scheduleUrl);
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: updatedVersion }))
    .mockResolvedValueOnce(new Response(invalidBody));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: dataset, fromCache: true, savedAt });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl, scheduleUrl]);
  expect(cache.put).not.toHaveBeenCalled();
  expect(entries.get(scheduleUrl)).toBe(original);
});

it('saves a valid download with no version when the phone cannot hash (no crypto.subtle), so offline never falls back to the older copy', async () => {
  vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('No subtle crypto'));
  seed();
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: updatedVersion })).mockResolvedValueOnce(new Response(updatedBody));

  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, checkedAt: now });
  const saved = entries.get(smallUrl)!;
  expect(saved.headers.get(versionHeader)).toBeNull();
  expect(await saved.clone().text()).toBe(updatedBody);

  // Offline later: the newer copy is used, not the one saved before it.
  fetchMock.mockReset().mockRejectedValue(new TypeError('Failed to fetch'));
  expect(await loadLiveSchedule(api, new AbortController().signal)).toEqual({ ds: updated, savedAt: now, fromCache: true });
  // A copy with no version skips the version check and downloads in full.
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([scheduleUrl]);
});

it('does not hash a download that fails validation', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest');
  seed();
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version: updatedVersion })).mockResolvedValueOnce(new Response('{"not":"a schedule"}'));
  const { signal } = new AbortController();

  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, savedAt, fromCache: true });
  expect(digest).not.toHaveBeenCalled();
  expect(entries.get(scheduleUrl)!.headers.get(versionHeader)).toBe(version);
});

it('notices when the server moved to another schedule after this page loaded one, and only then', async () => {
  const versionReply = (v: string) => new Response(JSON.stringify({ v: 1, version: v }));
  seed();
  fetchMock.mockResolvedValueOnce(versionReply(version));
  await loadLiveSchedule(api, new AbortController().signal);

  fetchMock.mockResolvedValueOnce(versionReply(version));
  expect(await checkLoadedSchedule(api)).toBe('same');
  fetchMock.mockRejectedValueOnce(new TypeError('offline'));
  expect(await checkLoadedSchedule(api)).toBeUndefined(); // cannot tell: never a reason to reload
  fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
  expect(await checkLoadedSchedule(api)).toBeUndefined();
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion));
  expect(await checkLoadedSchedule(api)).toEqual({ newer: updatedVersion }); // the weekly switch
  expect(fetchMock.mock.calls.at(-1)![0]).toBe(versionUrl);

  // After loading the new schedule the page is current again.
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion)).mockResolvedValueOnce(new Response(updatedBody));
  await loadLiveSchedule(api, new AbortController().signal);
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion));
  expect(await checkLoadedSchedule(api)).toBe('same');
  expect(await checkLoadedSchedule(undefined)).toBeUndefined();
});

it('reloads for a new schedule version a few times at most, so a failed download can recover without a reload loop', () => {
  const saved = new Map<string, string>();
  const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); } };
  const tries = (version: string) => Array.from({ length: SCHEDULE_RELOAD_TRIES + 2 }, () => mayReloadForSchedule(store, 'k', version));
  expect(tries('a'.repeat(64))).toEqual([true, true, true, false, false]);
  expect(tries('b'.repeat(64))).toEqual([true, true, true, false, false]); // a newer version starts over
  // A marker left by the earlier one-try build counts as one try already made.
  saved.set('k', 'c'.repeat(64));
  expect(tries('c'.repeat(64))).toEqual([true, true, false, false, false]);
  // Storage that cannot remember never allows a reload.
  expect(mayReloadForSchedule({ getItem: () => { throw new Error('blocked'); }, setItem: () => {} }, 'k', 'a'.repeat(64))).toBe(false);
  expect(mayReloadForSchedule({ getItem: () => null, setItem: () => { throw new Error('full'); } }, 'k', 'a'.repeat(64))).toBe(false);
});

const small = JSON.stringify(packSchedule(dataset, version));

it('opens from the small schedule alone, saves it beside the copy an older build still needs, and opens from it next time', async () => {
  seed('the full copy an older build saved');
  smallMock.mockResolvedValue(new Response(small));
  const signal = new AbortController().signal;
  const first = await loadLiveSchedule(api, signal);
  expect(first).toEqual({ ds: dataset, checkedAt: now });
  expect(fetchMock).not.toHaveBeenCalled();
  // An older build still open in another tab reads only the full address, and could not read the small kind there (Greptile, #704).
  expect(await entries.get(scheduleUrl)!.clone().text()).toBe('the full copy an older build saved');
  expect(entries.has(smallUrl)).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ v: 1, version }));
  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, savedAt: now, checkedAt: now });
  expect(smallMock).toHaveBeenCalledTimes(1);
  // With no connection the saved small copy opens too.
  fetchMock.mockRejectedValueOnce(new TypeError('offline'));
  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, savedAt: now, fromCache: true });
});

it.each([
  ['the newer one, saved since by an older build', now - 1000, updatedBody, updated],
  ['the small one, when it is newer', now - 2 * 86_400_000, updatedBody, dataset],
  ['the one that still reads', now - 1000, 'cut sho', dataset],
])('with two saved copies and no signal, opens %s', async (_, at, older, opens) => {
  seed(older, { [versionHeader]: updatedVersion, 'x-arriba-saved-at': String(at) });
  entries.set(smallUrl, new Response(small, { headers: { [versionHeader]: version, 'x-arriba-saved-at': String(now - 86_400_000) } }));
  fetchMock.mockRejectedValue(new TypeError('offline'));
  expect(await loadLiveSchedule(api, new AbortController().signal)).toMatchObject({ ds: opens, fromCache: true });
});

it.each([['cut short', small.slice(0, -40)], ['of another kind', '{"v":2}'], ['with a trip on a run that is not there', small.replace(/"run":\[0/, '"run":[9')]])('takes the full schedule when the small one is %s', async (_what, text) => {
  smallMock.mockResolvedValue(new Response(text));
  fetchMock.mockResolvedValueOnce(new Response(body));
  const opened = await loadLiveSchedule(api, new AbortController().signal);
  expect(opened).toEqual({ ds: dataset, checkedAt: now });
  expect([...entries.keys()]).toEqual([smallUrl]);
});

it('leaves a saved timetable when two tabs save the two kinds at the same moment', async () => {
  // Tab A gets the small one, tab B only the full one; both finish writing before either goes on.
  smallMock.mockResolvedValueOnce(new Response(small)).mockResolvedValueOnce(new Response('Not found', { status: 404 }));
  fetchMock.mockResolvedValueOnce(new Response(body));
  let writes = 0, both!: () => void;
  const written = new Promise<void>(resolve => { both = resolve; }), put = cache.put.getMockImplementation()!;
  cache.put.mockImplementation(async (...args: Parameters<typeof put>) => { await put(...args); if (++writes === 2) both(); await written; });
  try {
    await Promise.all([loadLiveSchedule(api, new AbortController().signal), loadLiveSchedule(api, new AbortController().signal)]);
  } finally { cache.put.mockImplementation(put); }
  expect([...entries.keys()]).toEqual([smallUrl]);
  fetchMock.mockRejectedValueOnce(new TypeError('offline'));
  expect(await loadLiveSchedule(api, new AbortController().signal)).toMatchObject({ ds: dataset, fromCache: true });
});
