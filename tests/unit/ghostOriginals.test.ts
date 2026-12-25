import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { GhostOriginals, ORIGINALS_PER_STEP, originalsCursor, secondRanges } from '../../worker/ghost-originals';
import { ghostSchedule } from '../../worker/ghost-rollup';
import { utcDate } from '../../worker/transit-trouble-reducer';
import { east, fixture, service } from '../helpers/transitTrouble';

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const start = east('23:45:00'), minute = 60_000;

function fixtureArchive() {
  const saved = new Map<string, Uint8Array<ArrayBuffer>>();
  const put = (at: number, payload = '') => {
    const raw = encode({ v: 1, source: 'NJ Transit BUSDV2', responses: [
      { method: 'getVehicleLocations', status: 'ok', mode: 'BUS', receivedAt: at, text: '[]' },
    ], payload });
    const gzip = new Uint8Array(gzipSync(raw)), sha256 = hash(raw);
    const key = `raw/v1/${utcDate(at)}/busdv-poll/${at}-${sha256}.json.gz`;
    saved.set(key, gzip);
    saved.set(key + '.manifest.json', encode({ v: 1, feed: 'busdv-poll', count: 1, upstreamHeaderTimestamp: null, receivedAt: at,
      rawBytes: raw.byteLength, gzipBytes: gzip.byteLength, gzipSHA256: hash(gzip), sha256, identical: 0 }));
    return key;
  };
  const bucket = {
    get: vi.fn(async (key: string) => {
      const value = saved.get(key);
      return value ? { size: value.byteLength, arrayBuffer: async () => value.slice().buffer } : null;
    }),
    list: vi.fn(async ({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit: number }) => {
      const keys = [...saved.keys()].filter(key => key.startsWith(prefix) && (!startAfter || key > startAfter)).sort();
      return { objects: keys.slice(0, limit).map(key => ({ key, size: saved.get(key)!.byteLength })), truncated: keys.length > limit };
    }),
  };
  return { bucket, put, saved };
}

it('reads no more than 20 bundles in a step, including when a manifest is split across listings', async () => {
  const { bucket, put, saved } = fixtureArchive();
  for (let i = 0; i < 27; i++) put(start + 30_000 * i);
  saved.delete(put(start + 30_000) + '.manifest.json');
  saved.delete(put(start + 60_000));
  const range = { from: start, to: start + 26 * 30_000 }, seen: (string | number)[] = [];
  const twoPages = async () => {
    let cursor = originalsCursor(range), done = false;
    for (let i = 0; !done && i < 4; i++) {
      const step = await new GhostOriginals(bucket).step(range, cursor, performance.now() + 5000, (at, value) => {
        seen.push(typeof value === 'string' ? value : at);
        return true;
      });
      expect(step.processed).toBeLessThanOrEqual(ORIGINALS_PER_STEP);
      if (i === 0) expect(step.processed).toBe(20);
      cursor = step.cursor;
      done = step.done;
    }
    return done;
  };
  expect(await twoPages()).toBe(true);
  expect(seen).toEqual(Array.from({ length: 27 }, (_, i) => i === 1 ? 'manifest-missing' : i === 2 ? 'bundle-missing' : start + 30_000 * i));
});

it.each(['gzip', 'raw'])('requires the %s checksum even when the other checksum matches', async which => {
  const { bucket, put, saved } = fixtureArchive(), key = put(start);
  const infoKey = key + '.manifest.json', info = JSON.parse(new TextDecoder().decode(saved.get(infoKey)));
  if (which === 'gzip') info.gzipSHA256 = 'a'.repeat(64);
  else {
    const different = encode({ v: 1, source: 'NJ Transit BUSDV2', responses: [{ method: 'getBusDV', status: 'ok', receivedAt: start }] });
    const gzip = new Uint8Array(gzipSync(different));
    saved.set(key, gzip);
    Object.assign(info, { rawBytes: different.byteLength, gzipBytes: gzip.byteLength, gzipSHA256: hash(gzip) });
  }
  saved.set(infoKey, encode(info));
  const range = { from: start, to: start }, result = vi.fn(() => true);
  await new GhostOriginals(bucket).step(range, originalsCursor(range), performance.now() + 5000, result);
  expect(result).toHaveBeenCalledExactlyOnceWith(start, 'checksum-mismatch');
});

it('checks the deadline between bundles and leaves the next one unread', async () => {
  const { bucket, put } = fixtureArchive();
  put(start); put(start + 30_000);
  const range = { from: start, to: start + 30_000 };
  let elapsed = 0;
  const time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  try {
    const step = await new GhostOriginals(bucket).step(range, originalsCursor(range), 10_000, () => { elapsed = 10_000; return true; });
    expect(step.processed).toBe(1);
    expect(step.done).toBe(false);
    expect(bucket.get).toHaveBeenCalledTimes(2);
  } finally { time.mockRestore(); }
});

it('merges only nearby midnight windows and leaves the daytime gap between both ends of a service date unread', () => {
  const ds = fixture(undefined, [service(300), service(49 * 60, 'next-night-window'), service(12 * 3600, 'day'),
    service(24 * 3600 + 600, 'late')]);
  expect(secondRanges(ghostSchedule(ds, '20261201'))).toEqual([
    { from: east('23:53:00', '2026-11-30'), to: east('01:19:00') },
    { from: east('23:58:00'), to: east('00:40:00', '2026-12-02') },
  ]);
});

it('gives the two sides of the spring time change separate Eastern midnight windows', () => {
  const ds = fixture(undefined, [service(30 * 60), service(24 * 3600 + 40 * 60, 'late')]);
  ds.meta.transcribed = { issued: '2026-01-01', documentId: 'synthetic' };
  const [first, second] = secondRanges(ghostSchedule(ds, '20260308'));
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(second!.from - first!.from).toBe(23 * 3600_000 + 10 * minute);
});
