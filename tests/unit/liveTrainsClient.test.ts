import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LiveTrainsSnapshot } from '../../src/data/liveTrains';
import { resetServerClock } from '../../src/data/appClock';
import { LIVE_TRAINS_MAX_AGE_MS, LIVE_TRAINS_SOURCE, type LiveTrainReading } from '../../src/domain/liveTrains';

const { createLiveTrainsLoader } = await import('../../src/data/liveTrains');
const NOW = Date.parse('2026-11-04T12:20:00Z'), API = 'https://test-worker.invalid';
const packet: LiveTrainReading = {
  v: 1, source: LIVE_TRAINS_SOURCE, receivedAt: NOW, feedAt: NOW, state: 'live',
  trains: [{ n: '91', d: '20261103', s: [['901', 120, 45]] }],
};
class TestPage extends EventTarget {
  hidden = false;
  hide(hidden: boolean) {
    this.hidden = hidden;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(NOW);
  resetServerClock();
});
afterEach(() => { vi.useRealTimers(); });

it('gives the cancelled trains and skipped stops only while the reading is fresh', async () => {
  const page = new TestPage(), listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const marked: LiveTrainReading = { ...packet, trains: [...packet.trains, { n: '92', d: '20261103', s: [], x: true }] };
  let answer: () => Response = () => Response.json(marked);
  const stop = createLiveTrainsLoader(API, page, async () => answer())(listener);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(listener.mock.lastCall![0].marks)).toEqual([marked.trains[1]]);
  answer = () => new Response('', { status: 503 });
  await vi.advanceTimersByTimeAsync(LIVE_TRAINS_MAX_AGE_MS + 1_000);
  expect(listener.mock.lastCall![0]).toMatchObject({ state: 'unavailable', marks: '' });
  stop();
});

it('shares one bare fetch between listeners and paces request starts by at least 30 seconds', async () => {
  const request = vi.fn(async function (this: unknown, resource: RequestInfo | URL, options?: RequestInit) {
    expect(this).toBeUndefined();
    expect(String(resource)).toBe(API + '/v1/trains');
    expect(options?.credentials).toBe('omit');
    expect(options?.cache).toBe('no-store'); // A stored copy's time stamp would move the app's clock back.
    return Response.json(packet);
  });
  const page = new TestPage();
  const subscribe = createLiveTrainsLoader(API, page, request);
  const first = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const second = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stopFirst = subscribe(first), stopSecond = subscribe(second);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  const reading = first.mock.lastCall![0];
  expect(reading).toBe(second.mock.lastCall![0]);
  expect(reading.state).toBe('live');
  expect(reading.feedAt).toBe(NOW);
  expect(reading.train('00091', '20261103')).toEqual(packet.trains[0]);
  expect(reading.train('91', '20261104')).toBeUndefined();
  expect(reading.train('92', '20261103')).toBeUndefined();

  stopFirst();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  stopSecond();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(request).toHaveBeenCalledTimes(2);

  const stopThird = subscribe(vi.fn());
  expect(request).toHaveBeenCalledTimes(3);
  stopThird();
  await vi.advanceTimersByTimeAsync(0);
});

it('does not poll while hidden, aborts an in-flight request, and waits for it to settle before another', async () => {
  const page = new TestPage();
  let finish: (response: Response) => void = () => {};
  const request = vi.fn((_url: RequestInfo | URL, _options?: RequestInit) => new Promise<Response>(resolve => { finish = resolve; }));
  page.hide(true);
  const subscribe = createLiveTrainsLoader(API, page, request);
  const listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stop = subscribe(listener);
  expect(request).not.toHaveBeenCalled();
  page.hide(false);
  expect(request).toHaveBeenCalledTimes(1);
  const signal = request.mock.lastCall?.[1]?.signal;
  page.hide(true);
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(1);
  page.hide(false);
  expect(request).toHaveBeenCalledTimes(1);
  finish(Response.json(packet));
  await vi.advanceTimersByTimeAsync(0);
  expect(listener.mock.lastCall?.[0].state).toBe('unavailable');
  expect(request).toHaveBeenCalledTimes(2);
  stop();
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  finish(Response.json(packet));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps expired times out of held snapshots, and rejects a stale cached live answer', async () => {
  const nearExpiry = { ...packet, feedAt: NOW - 299_000 };
  const request = vi.fn(async () => Response.json(nearExpiry));
  const listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stop = createLiveTrainsLoader(API, new TestPage(), request)(listener);
  await vi.advanceTimersByTimeAsync(0);
  const held = listener.mock.lastCall![0];
  expect(held.state).toBe('live');
  await vi.advanceTimersByTimeAsync(1001);
  expect(held.state).toBe('unavailable');
  expect(held.train('91', '20261103')).toBeUndefined();
  expect(listener.mock.lastCall?.[0]).toMatchObject({ state: 'unavailable', feedAt: nearExpiry.feedAt });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(listener.mock.lastCall?.[0].state).toBe('unavailable');
  stop();
});

it('keeps the last good answer through a bad body and a restarted server with nothing to show, until it expires', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(packet))
    .mockResolvedValueOnce(Response.json({ ...packet, trains: [{ ...packet.trains[0], d: '20260230' }] }))
    .mockImplementation(async () => Response.json({ ...packet, feedAt: null, receivedAt: null, state: 'unavailable', trains: [] }));
  const listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stop = createLiveTrainsLoader(API, undefined, request)(listener);
  await vi.advanceTimersByTimeAsync(0);
  expect(listener.mock.lastCall?.[0].state).toBe('live');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener.mock.lastCall?.[0].state).toBe('live');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(3);
  expect(listener.mock.lastCall?.[0].state).toBe('live');
  await vi.advanceTimersByTimeAsync(LIVE_TRAINS_MAX_AGE_MS);
  expect(listener.mock.lastCall?.[0].state).toBe('unavailable');
  stop();
});

it('times out a hung request and waits for the next paced attempt', async () => {
  const request = vi.fn((_url: RequestInfo | URL, options?: RequestInit) => new Promise<Response>((_, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }));
  const listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stop = createLiveTrainsLoader(API, undefined, request)(listener);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  expect(listener.mock.lastCall?.[0].state).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(21_999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(0);
});

it('never steps back to an older answer', async () => {
  const older = { ...packet, feedAt: NOW - 60_000, trains: [{ ...packet.trains[0], s: [['901', 180, 5]] }] };
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json(packet))
    .mockResolvedValueOnce(Response.json(older));
  const listener = vi.fn<(snapshot: LiveTrainsSnapshot) => void>();
  const stop = createLiveTrainsLoader(API, undefined, request)(listener);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(listener.mock.lastCall?.[0].feedAt).toBe(NOW);
  expect(listener.mock.lastCall?.[0].train('91', '20261103')?.s).toEqual([['901', 120, 45]]);
  stop();
});
