import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadLiveSchedule, mayReloadForSchedule, newerScheduleVersion, SCHEDULE_RELOAD_TRIES } from '../../src/data/liveSchedule';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const api = 'https://worker.example.test';
const scheduleUrl = api + '/v1/schedule';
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
};
const open = vi.fn(async () => cache);
const fetchMock = vi.fn<typeof fetch>();

function seed(text = body, headers: Record<string, string> = { [versionHeader]: version }) {
  entries.set(scheduleUrl, new Response(text, { headers: { 'x-arriba-saved-at': String(savedAt), ...headers } }));
}

beforeEach(() => {
  entries.clear();
  vi.clearAllMocks();
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected request'));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('caches', { open });
  vi.spyOn(Date, 'now').mockReturnValue(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['headers', 'body'])('uses the saved timetable after 3 seconds waiting for version %s', async phase => {
  seed();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let started!: (signal: AbortSignal) => void;
  const waiting = new Promise<AbortSignal>(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(async (_url, init) => {
    const signal = init!.signal!;
    const read = () => new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started(signal);
    });
    if (phase === 'headers') return read();
    const response = new Response();
    response.json = read;
    return response;
  });
  const parent = new AbortController();
  const result = loadLiveSchedule(api, parent.signal);
  const versionSignal = await waiting;
  await vi.advanceTimersByTimeAsync(2999);
  expect(versionSignal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(versionSignal.aborted).toBe(true);
  expect(parent.signal.aborted).toBe(false);
  expect(await result).toEqual({ ds: dataset, fromCache: true, savedAt });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([versionUrl]);
});

it('downloads and saves the exact response text and its SHA-256 on first open', async () => {
  fetchMock.mockResolvedValueOnce(new Response(body));
  const { signal } = new AbortController();

  expect(await loadLiveSchedule(api, signal)).toEqual({ ds: dataset, checkedAt: now });
  expect(fetchMock.mock.calls).toEqual([[scheduleUrl, { signal, cache: 'no-store', credentials: 'omit', redirect: 'error' }]]);
  expect(open).toHaveBeenCalledWith('dale-live-schedule-v1');
  const saved = entries.get(scheduleUrl)!;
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
  const saved = entries.get(scheduleUrl)!;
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
  expect(entries.get(scheduleUrl)!.headers.get(versionHeader)).toBe(updatedVersion);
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
  expect(entries.get(scheduleUrl)?.headers.get(versionHeader)).toBe(updatedVersion);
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
  const saved = entries.get(scheduleUrl)!;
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
  expect(await newerScheduleVersion(api)).toBeUndefined(); // same schedule
  fetchMock.mockRejectedValueOnce(new TypeError('offline'));
  expect(await newerScheduleVersion(api)).toBeUndefined(); // cannot tell: never a reason to reload
  fetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }));
  expect(await newerScheduleVersion(api)).toBeUndefined();
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion));
  expect(await newerScheduleVersion(api)).toBe(updatedVersion); // the weekly switch
  expect(fetchMock.mock.calls.at(-1)![0]).toBe(versionUrl);

  // After loading the new schedule the page is current again.
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion)).mockResolvedValueOnce(new Response(updatedBody));
  await loadLiveSchedule(api, new AbortController().signal);
  fetchMock.mockResolvedValueOnce(versionReply(updatedVersion));
  expect(await newerScheduleVersion(api)).toBeUndefined();
  expect(await newerScheduleVersion(undefined)).toBeUndefined();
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
