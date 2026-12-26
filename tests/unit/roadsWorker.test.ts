import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { roadRouting } from '../../src/data/roadRouting';
import { chasePhone, chaseRoadStops } from '../fixtures/chaseRoads';

const asset = 'https://example.test/dale/data/roads.dat?v=1-1';
const load = { type: 'load', url: asset } as const;
const drive = { type: 'drive', id: 1, from: chasePhone, stops: [undefined, ...Object.values(chaseRoadStops)] } as const;

it('loads and unzips the real graph once, returning drives in trip-stop order', async () => {
  const send = vi.fn();
  const fetchRoads = vi.fn(async () => new Response(readFileSync(new URL('../../public/data/roads.dat', import.meta.url))));
  const handle = roadRouting(send, fetchRoads);
  expect(fetchRoads).not.toHaveBeenCalled();
  await Promise.all([handle(load), handle(drive)]);
  await handle(load);
  await handle({ ...drive, id: 2, from: { lat: 41.1, lon: -74.02 } });
  expect(fetchRoads).toHaveBeenCalledExactlyOnceWith(asset, { cache: 'no-cache' });
  expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'drive', id: 1, result: { state: 'ready' } });
  const routed = send.mock.calls[0]![0].result.drives;
  expect(routed[0]).toBeUndefined();
  expect(routed.slice(1)).toHaveLength(3);
  for (const route of routed.slice(1)) {
    expect(route.metres).toBeGreaterThan(1_000);
    expect(route.seconds).toBeGreaterThan(60);
    expect(route.seconds).toBeLessThan(900);
  }
  expect(send.mock.calls[1]?.[0]).toEqual({ type: 'drive', id: 2, result: { state: 'outside' } });
});

it('rejects a missing or malformed map without pretending to know a drive time', async () => {
  for (const response of [new Response(null, { status: 404 }), new Response('not a road map')]) {
    const send = vi.fn();
    await roadRouting(send, async () => response)(load);
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
  }
});

it('treats browsers without gzip decompression as a load failure before fetching', async () => {
  vi.stubGlobal('DecompressionStream', undefined);
  try {
    const send = vi.fn(), fetchRoads = vi.fn();
    await roadRouting(send, fetchRoads)(load);
    expect(fetchRoads).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
  } finally {
    vi.unstubAllGlobals();
  }
});
