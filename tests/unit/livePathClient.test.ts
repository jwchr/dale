import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetServerClock } from '../../src/data/appClock';
import { createLivePathLoader, type LivePathSnapshot } from '../../src/data/livePath';
import { LIVE_PATH_SOURCE, type LivePathReading } from '../../src/domain/livePath';

const NOW = Date.parse('2026-12-26T14:15:00Z'), API = 'https://test-worker.invalid';
const packet: LivePathReading = {
  v: 1, source: LIVE_PATH_SOURCE, receivedAt: NOW, state: 'live',
  trains: [-1, 1].map(delta => ({
    station: '33S', direction: 'NJ', target: 'HOB', viaHoboken: false, at: NOW / 1000 - 80, expectedAt: NOW / 1000 + delta,
  })),
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.setSystemTime(NOW);
  resetServerClock();
});
afterEach(() => vi.useRealTimers());

it('uses a bare PATH request and filters past arrivals even from a held cached answer', async () => {
  const request = vi.fn(async function (this: unknown, url: RequestInfo | URL, options?: RequestInit) {
    expect(this).toBeUndefined();
    expect(String(url)).toBe(API + '/v1/path');
    expect(options?.credentials).toBe('omit');
    return Response.json(packet);
  });
  const listen = vi.fn<(snapshot: LivePathSnapshot) => void>();
  const stop = createLivePathLoader(API, undefined, request)(listen);
  await vi.advanceTimersByTimeAsync(0);
  const held = listen.mock.lastCall![0];
  expect(held).toMatchObject({ state: 'live', receivedAt: NOW, trains: [packet.trains[1]] });
  await vi.advanceTimersByTimeAsync(1001);
  expect(held.trains).toEqual([]);
  expect(held.state).toBe('live');
  expect(request).toHaveBeenCalledTimes(1);
  stop();
});

it('expires held snapshots at five minutes and declines a stale live reply', async () => {
  const nearExpiry = { ...packet, receivedAt: NOW - 299_000, trains: packet.trains.map(train => ({ ...train, at: NOW / 1000 - 299 })) };
  const request = vi.fn(async () => Response.json(nearExpiry));
  const listen = vi.fn<(snapshot: LivePathSnapshot) => void>();
  const stop = createLivePathLoader(API, undefined, request)(listen);
  await vi.advanceTimersByTimeAsync(0);
  const held = listen.mock.lastCall![0];
  expect(held.state).toBe('live');
  await vi.advanceTimersByTimeAsync(1001);
  expect(held.state).toBe('unavailable');
  expect(listen.mock.lastCall![0]).toMatchObject({ state: 'unavailable', trains: [] });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(request).toHaveBeenCalledTimes(2);
  expect(listen.mock.lastCall![0].state).toBe('unavailable');
  stop();
});

it('drops one PATH row at its own five minutes while the rest of the answer stays', async () => {
  const aging = { ...packet, trains: [
    { ...packet.trains[1]!, expectedAt: NOW / 1000 + 600, at: NOW / 1000 - 299 },
    { ...packet.trains[1]!, expectedAt: NOW / 1000 + 700, at: NOW / 1000 - 60 },
  ] };
  const listen = vi.fn<(snapshot: LivePathSnapshot) => void>();
  const stop = createLivePathLoader(API, undefined, vi.fn(async () => Response.json(aging)))(listen);
  await vi.advanceTimersByTimeAsync(0);
  const held = listen.mock.lastCall![0];
  expect(held.trains).toEqual(aging.trains);
  await vi.advanceTimersByTimeAsync(2000);
  expect(held.state).toBe('live');
  expect(held.trains).toEqual([aging.trains[1]]);
  stop();
});

it('stops calling a board live five minutes after its newest row, however recently PATH repeated it', async () => {
  const frozen = { ...packet, trains: [{ ...packet.trains[1]!, expectedAt: NOW / 1000 + 600, at: NOW / 1000 - 299 }] };
  const listen = vi.fn<(snapshot: LivePathSnapshot) => void>();
  const stop = createLivePathLoader(API, undefined, vi.fn(async () => Response.json(frozen)))(listen);
  await vi.advanceTimersByTimeAsync(0);
  expect(listen.mock.lastCall![0].state).toBe('live');
  await vi.advanceTimersByTimeAsync(1001);
  expect(listen.mock.lastCall![0]).toMatchObject({ state: 'unavailable', receivedAt: NOW, trains: [] });
  stop();
});

it('asks past the browser cache and never steps back to an older answer', async () => {
  // PATH's newer answer can hold an older board: its receipt is later, its rows are not.
  const older = { ...packet, receivedAt: NOW + 20_000, trains: packet.trains.map(train => ({ ...train, at: train.at - 60 })) };
  const asked: (string | undefined)[] = [];
  const request = vi.fn(async (_url: RequestInfo | URL, options?: RequestInit) => {
    asked.push(options?.cache);
    return Response.json(asked.length === 1 ? packet : older);
  });
  const listen = vi.fn<(snapshot: LivePathSnapshot) => void>();
  const stop = createLivePathLoader(API, undefined, request)(listen);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(asked).toEqual(['no-store', 'no-store']);
  expect(listen.mock.lastCall![0]).toMatchObject({ state: 'live', receivedAt: NOW });
  stop();
});
