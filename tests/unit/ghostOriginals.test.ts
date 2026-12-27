import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { packRawAnswers, rawPackName, type RawPackManifest } from '../../src/domain/rawPack';
import { GhostOriginals, ORIGINALS_PER_STEP, originalsCursor, rebuildBoardBundle, secondRanges,
  type BoardRebuild, type OriginalError, type OriginalsCursor } from '../../worker/ghost-originals';
import { ghostSchedule } from '../../worker/ghost-rollup';
import { ArchiveFailure } from '../../worker/transit-trouble-archive';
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

it('reads no more than 30 bundles in a step, including when a manifest is split across listings', async () => {
  const { bucket, put, saved } = fixtureArchive();
  for (let i = 0; i < 37; i++) put(start + 30_000 * i);
  saved.delete(put(start + 30_000) + '.manifest.json');
  saved.delete(put(start + 60_000));
  const range = { from: start, to: start + 36 * 30_000 }, seen: (string | number)[] = [];
  const twoPages = async () => {
    let cursor = originalsCursor(range), done = false;
    for (let i = 0; !done && i < 4; i++) {
      const step = await new GhostOriginals(bucket).step(range, cursor, performance.now() + 5000, (at, value) => {
        seen.push(typeof value === 'string' ? value : at);
        return true;
      });
      expect(step.processed).toBeLessThanOrEqual(ORIGINALS_PER_STEP);
      if (i === 0) expect(step.processed).toBe(30);
      cursor = step.cursor;
      done = step.done;
    }
    return done;
  };
  expect(await twoPages()).toBe(true);
  expect(seen).toEqual(Array.from({ length: 37 }, (_, i) => i === 1 ? 'manifest-missing' : i === 2 ? 'bundle-missing' : start + 30_000 * i));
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

it('checks the deadline between bundles and leaves the next one, already being read, to the next step', async () => {
  const { bucket, put } = fixtureArchive();
  put(start); put(start + 30_000);
  const range = { from: start, to: start + 30_000 };
  let elapsed = 0;
  const time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  try {
    const step = await new GhostOriginals(bucket).step(range, originalsCursor(range), 10_000, () => { elapsed = 10_000; return true; });
    expect(step.processed).toBe(1);
    expect(step.done).toBe(false);
    expect(step.cursor.after).toContain(`/${start}-`);
    expect(bucket.get).toHaveBeenCalledTimes(4);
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

function packFixture() {
  const archive = fixtureArchive();
  const pack = (keys: string[]) => {
    const answers = keys.sort().map(key => {
      const gzip = archive.saved.get(key)!;
      const manifest = JSON.parse(new TextDecoder().decode(archive.saved.get(key + '.manifest.json'))) as RawPackManifest;
      archive.saved.delete(key);
      archive.saved.delete(key + '.manifest.json');
      return { gzip, manifest };
    });
    const bytes = packRawAnswers(answers);
    const key = `raw/v1/${utcDate(answers[0]!.manifest.receivedAt)}/busdv-poll/${rawPackName(answers, hash(bytes))}`;
    archive.saved.set(key, bytes);
    return key;
  };
  return { ...archive, pack, reader: new GhostOriginals(archive.bucket) };
}

it('reads a day of packs one pack a step, and opens each pack once', async () => {
  const { bucket, put, pack, reader } = packFixture();
  const from = Date.parse('2026-12-25T00:00:00Z'), quarter = 15 * minute;
  const times = Array.from({ length: 96 }, (_, q) => Array.from({ length: 30 }, (_, i) => from + q * quarter + i * 30_000));
  for (const answers of times) pack(answers.map(at => put(at)));
  const range = { from, to: from + 96 * quarter - 1 };
  const seen: (number | OriginalError)[] = [];
  let cursor = originalsCursor(range), done = false, steps = 0;
  for (; !done && steps < 200; steps++) {
    bucket.get.mockClear();
    const step = await reader.step(range, cursor, performance.now() + 15_000, (at, value) => {
      seen.push(typeof value === 'string' ? value : at);
      return true;
    });
    // The clock stands still while a Worker computes, so the count must stop a step, not only the deadline.
    expect(step.processed).toBe(30);
    expect(bucket.get).toHaveBeenCalledTimes(1);
    expect(step.error).toBeUndefined();
    cursor = step.cursor;
    done = step.done;
  }
  expect(steps).toBe(96);
  expect(seen).toEqual(times.flat());
  expect(bucket.list).toHaveBeenCalledTimes(steps);
  expect(bucket.list.mock.calls[0]?.[0]).toMatchObject({ startAfter: `raw/v1/2026-12-25/busdv-poll/${from}`, limit: 1000 });
});

it('merges two packs and a standalone answer in a quarter without reporting a board bundle gap', async () => {
  const { bucket, put, pack, reader } = packFixture();
  const range = { from: start, to: start + 90_000 };
  const first = pack([put(start), put(start + 60_000)]);
  const single = put(start + 30_000);
  const last = pack([put(range.to)]);
  const rebuild: BoardRebuild = { span: { ...range, complete: true }, cursor: originalsCursor(range), samples: {} };
  const notes: OriginalError[] = [], seen: number[] = [];
  const step = await reader.step(range, rebuild.cursor, performance.now() + 5000, (at, value) => {
    seen.push(at);
    rebuildBoardBundle(rebuild, at, value, new Map(), reason => notes.push(reason));
    return true;
  });
  expect(step.done).toBe(true);
  expect(seen).toEqual([start, start + 30_000, start + 60_000, range.to]);
  expect(notes).toEqual([]);
  expect(bucket.get.mock.calls.map(([key]) => key)).toEqual([first, single + '.manifest.json', single, last]);
});

it('starts inside a pack and includes the upper bound', async () => {
  const { put, pack, reader } = packFixture();
  pack([put(start), put(start + 30_000), put(start + 60_000), put(start + 90_000)]);
  const range = { from: start + 10_000, to: start + 60_000 }, seen: (number | string)[] = [];
  const step = await reader.step(range, originalsCursor(range), performance.now() + 5000, (at, value) => {
    seen.push(typeof value === 'string' ? value : at);
    return true;
  });
  expect(step.done).toBe(true);
  expect(seen).toEqual([start + 30_000, start + 60_000]);
});

it.each(['take', 'deadline', 'step-limit', 'archive-retry'])('resumes inside a pack after %s without repeats', async stop => {
  const { put, pack, reader } = packFixture();
  const times = [start, start + 30_000, start + 60_000];
  const keys = times.map(at => put(at));
  pack(keys);
  const range = { from: start, to: times[2]! }, seen: (number | string)[] = [];
  let now = 0;
  const deadline = vi.spyOn(performance, 'now').mockImplementation(() => now);
  try {
    const first = await reader.step(range, originalsCursor(range), 5000, (at, value) => {
      if (at === start && stop === 'deadline') now = 5000;
      if (at !== start) {
        if (stop === 'take') return false;
        if (stop === 'step-limit' || stop === 'archive-retry') throw new ArchiveFailure(stop);
      }
      seen.push(typeof value === 'string' ? value : at);
      return true;
    });
    expect(first).toMatchObject({ done: false, processed: 1, cursor: { after: keys[0] + '.manifest.json' } });
    if (stop === 'step-limit' || stop === 'archive-retry') expect(first.error?.reason).toBe(stop);
    now = 0;
    const second = await reader.step(range, first.cursor, 5000, (at, value) => {
      seen.push(typeof value === 'string' ? value : at);
      return true;
    });
    expect(second.done).toBe(true);
    expect(seen).toEqual(times);
  } finally { deadline.mockRestore(); }
});

it('keeps its last receipt when verification runs out of time inside a pack', async () => {
  const { put, pack, reader } = packFixture();
  const range = { from: start, to: start + 30_000 };
  const first = put(start), second = put(range.to);
  pack([first, second]);
  const hash = crypto.subtle.digest.bind(crypto.subtle);
  let calls = 0;
  const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
    if (++calls === 4) throw new ArchiveFailure('step-limit', 'io-timeout');
    return hash(...args);
  });
  const seen: (number | string)[] = [];
  const take = (at: number, value: unknown) => { seen.push(typeof value === 'string' ? value : at); return true; };
  try {
    const firstStep = await reader.step(range, originalsCursor(range), performance.now() + 5000, take);
    expect(firstStep).toMatchObject({ done: false, processed: 1, cursor: { after: first + '.manifest.json' },
      error: { reason: 'step-limit', cause: 'io-timeout' } });
    const resumed = await reader.step(range, firstStep.cursor, performance.now() + 5000, take);
    expect(resumed).toMatchObject({ done: true, processed: 1, cursor: { after: second + '.manifest.json' } });
    expect(seen).toEqual([start, range.to]);
  } finally { digest.mockRestore(); }
});

it('rejects an oversized pack before reading the object body', async () => {
  const { bucket, put, pack, reader } = packFixture();
  pack([put(start)]);
  const arrayBuffer = vi.fn();
  bucket.get.mockResolvedValueOnce({ size: 20_000_001, arrayBuffer });
  const range = { from: start, to: start }, take = vi.fn(() => true);
  expect((await reader.step(range, originalsCursor(range), performance.now() + 5000, take)).done).toBe(true);
  expect(arrayBuffer).not.toHaveBeenCalled();
  expect(take).toHaveBeenCalledExactlyOnceWith(start, 'bundle-invalid');
});

it('keeps no more than two full packs in memory when damaged saves overlap, and still finishes', async () => {
  const { bucket, put, pack, reader } = packFixture();
  const big = () => randomBytes(10_500_000).toString('base64');
  const range = { from: start, to: start + 5 * 30_000 };
  // Three packs of about 10.5 MB, each still open when the next one starts.
  const packs = [0, 1, 2].map(i => pack([put(start + i * 30_000, big()), put(start + (i + 3) * 30_000)]));
  const seen: (string | number)[] = [];
  const step = await reader.step(range, originalsCursor(range), performance.now() + 60_000, (at, value) => {
    seen.push(typeof value === 'string' ? `${value} ${at}` : at);
    return true;
  });
  expect(step.done).toBe(true);
  expect(seen).toEqual([start, start + 30_000, `too-many ${start + 60_000}`, start + 90_000, start + 120_000]);
  expect(bucket.get.mock.calls.map(([key]) => key)).toEqual(packs.slice(0, 2));
}, 30_000);

it.each([false, true])('resumes an old standalone cursor with last-listed-key case %s', async wasLast => {
  const { put, pack, reader } = packFixture();
  const old = put(start + 30_000) + '.manifest.json';
  pack([put(start), put(start + 60_000)]);
  if (!wasLast) put(start + 90_000);
  const range = { from: start, to: start + 90_000 };
  const cursor = { ...originalsCursor(range), after: old };
  const seen: (string | number)[] = [];
  const step = await reader.step(range, cursor, performance.now() + 5000, (at, value) => {
    seen.push(typeof value === 'string' ? value : at);
    return true;
  });
  expect(step.done).toBe(true);
  expect(seen).toEqual(wasLast ? [start + 60_000] : [start + 60_000, start + 90_000]);
});

it.each(['bundle-missing', 'checksum-mismatch', 'bundle-invalid'] as const)(
  'reports %s once across a checkpoint and still delivers standalone answers in the pack span', async fault => {
    const { bucket, put, pack, saved, reader } = packFixture();
    const first = start, last = start + 90_000;
    let key = pack([put(first), put(last)]);
    if (fault === 'bundle-missing') bucket.get.mockImplementationOnce(async () => null);
    if (fault === 'checksum-mismatch') saved.get(key)![0]! ^= 1;
    if (fault === 'bundle-invalid') {
      const bytes = saved.get(key)!.slice(0, -1);
      saved.delete(key);
      key = key.replace(/[a-f0-9]{64}\.pack$/, hash(bytes) + '.pack');
      saved.set(key, bytes);
    }
    const middle = start + 45_000, later = start + 105_000;
    put(middle);
    put(later);
    const range = { from: start + 5000, to: later }, seen: [number, OriginalError | 'ok'][] = [];
    const time = vi.spyOn(performance, 'now');
    let elapsed = 0;
    time.mockImplementation(() => elapsed);
    try {
      const page = await reader.step(range, originalsCursor(range), 5000, (at, value) => {
        seen.push([at, typeof value === 'string' ? value : 'ok']);
        elapsed = 5000;
        return true;
      });
      const packHash = key.slice(-69, -5);
      expect(page).toMatchObject({ processed: 1, done: false,
        cursor: { after: `raw/v1/${utcDate(first)}/busdv-poll/${range.from}-`, bad: [packHash] } });
      bucket.get.mockClear();
      elapsed = 0;
      const resumed = await reader.step(range, page.cursor, 5000, (at, value) => {
        seen.push([at, typeof value === 'string' ? value : 'ok']);
        return true;
      });
      expect(resumed.done).toBe(true);
      expect(seen).toEqual([[range.from, fault], [middle, 'ok'], [later, 'ok']]);
      expect(bucket.get.mock.calls.map(([name]) => name)).not.toContain(key);
    } finally { time.mockRestore(); }
  });

it('gets past more unreadable packs than one step can open, opening each once', async () => {
  const { bucket, put, pack, saved, reader } = packFixture();
  const count = 2 * ORIGINALS_PER_STEP;
  for (let i = 0; i < count; i++) saved.get(pack([put(start + i, 'a'), put(start + 10 * minute + i, 'b')]))![0]! ^= 1;
  put(start + 12 * minute);
  const range = { from: start, to: start + 12 * minute }, seen: (string | number)[] = [];
  let cursor = originalsCursor(range), done = false;
  for (let i = 0; i < 6 && !done; i++) ({ cursor, done } = await reader.step(range, cursor, performance.now() + 5000, (at, value) => {
    seen.push(typeof value === 'string' ? value : at);
    return true;
  }));
  expect(done).toBe(true);
  expect(seen).toEqual([...Array.from({ length: count }, () => 'checksum-mismatch'), range.to]);
  expect(bucket.get.mock.calls.filter(([key]) => key.endsWith('.pack'))).toHaveLength(count);
});

it('reports a pack lost between steps at the last moment of the range, whatever its hash', async () => {
  for (const payload of 'abcdefgh') {
    const { bucket, put, pack, reader } = packFixture();
    const range = { from: start, to: start + minute }, seen: (string | number)[] = [];
    pack([put(start), put(range.to)]);
    const single = put(range.to, payload);
    const take = (at: number, value: unknown) => { seen.push(typeof value === 'string' ? value : at); return true; };
    bucket.get.mockImplementationOnce(async () => null);
    const cursor: OriginalsCursor = { ...originalsCursor(range), after: single + '.manifest.json' };
    const page = await reader.step(range, cursor, performance.now() + 5000, take);
    expect(page).toMatchObject({ done: true, processed: 1 });
    expect(seen).toEqual(['bundle-missing']);
  }
});

it('uses only quarters proven complete by a truncated listing', async () => {
  const { bucket, put, pack, reader } = packFixture();
  const later = start + 15 * minute;
  const first = pack([put(start)]);
  const second = pack([put(later)]);
  const range = { from: start, to: later };
  bucket.list.mockResolvedValueOnce({ objects: [first, second].map(key => ({ key, size: 1 })), truncated: true });
  const seen: number[] = [];
  const take = (at: number) => { seen.push(at); return true; };
  const page = await reader.step(range, originalsCursor(range), performance.now() + 5000, take);
  expect(page).toMatchObject({ processed: 1, done: false });
  expect(bucket.get.mock.calls.map(([key]) => key)).toEqual([first]);
  expect((await reader.step(range, page.cursor, performance.now() + 5000, take)).done).toBe(true);
  expect(seen).toEqual([start, later]);
});

it('crosses UTC midnight and orders a pack and a standalone answer by hash in the same millisecond', async () => {
  const { put, pack, reader, bucket } = packFixture();
  const midnight = Date.parse('2026-12-25T00:00:00Z');
  const range = { from: midnight - 1, to: midnight };
  const before = put(range.from, 'before');
  const a = put(midnight, 'one'), b = put(midnight, 'two');
  const [inside, standalone] = [a, b].sort();
  pack([before]);
  pack([inside!]);
  let seen = 0;
  const take = (_at: number, value: unknown) => { expect(typeof value).toBe('object'); return ++seen !== 3; };
  const first = await reader.step(range, originalsCursor(range), performance.now() + 5000, take);
  const secondCursor: OriginalsCursor = { partition: '2026-12-25' };
  expect(first).toMatchObject({ cursor: secondCursor, done: false, processed: 1 });
  const second = await reader.step(range, first.cursor, performance.now() + 5000, take);
  expect(second).toMatchObject({ cursor: { after: inside + '.manifest.json' }, done: false, processed: 1 });
  const third = await reader.step(range, second.cursor, performance.now() + 5000, () => true);
  expect(third).toMatchObject({ cursor: { after: standalone + '.manifest.json' }, done: true, processed: 1 });
  expect(bucket.list.mock.calls[1]?.[0].startAfter).toBe(`raw/v1/2026-12-25/busdv-poll/${midnight}`);
});

it.each([0, 45])('lists a quarter with more files than one listing holds to its end, after %s empty minutes', async empty => {
  const { bucket, put, reader } = packFixture();
  // One answer is two files, so 501 of them do not fit in one listing of 1,000.
  const times = Array.from({ length: 501 }, (_, i) => start + i * 1000);
  for (const at of times) put(at);
  const range = { from: start - empty * minute, to: times.at(-1)! }, seen: number[] = [];
  // Every listing after the first is asked for, and a refusal leaves the cursor where it was.
  const first = originalsCursor(range), refused = await reader.step(range, first, performance.now() + 15_000, () => true, () => false);
  expect(refused).toEqual({ done: false, cursor: first, processed: 0, error: undefined });
  expect(bucket.list).toHaveBeenCalledTimes(1);
  bucket.list.mockClear();
  let cursor = first, done = false, steps = 0, more = 0;
  for (; !done && steps < 30; steps++) {
    const step = await reader.step(range, cursor, performance.now() + 15_000, at => { seen.push(at); return true; }, () => { more++; return true; });
    expect(step.error).toBeUndefined();
    ({ cursor, done } = step);
  }
  expect(done).toBe(true);
  expect(seen).toEqual(times);
  expect(bucket.list.mock.calls.slice(0, 2).map(([options]) => options.startAfter?.slice(-14)))
    .toEqual([expect.stringContaining(String(range.from)), '.manifest.json']);
  expect(more).toBeGreaterThan(0);
  expect(bucket.list).toHaveBeenCalledTimes(steps + more);
});

it('ends an empty range without listing a crowded quarter that starts after it', async () => {
  const { bucket, put, reader } = packFixture(), later = start + 15 * minute;
  for (let i = 0; i < 501; i++) put(later + i * 1000);
  const range = { from: start, to: start + 14 * minute }, more = vi.fn(() => false);
  expect(await reader.step(range, originalsCursor(range), performance.now() + 5000, () => true, more)).toMatchObject({ done: true, processed: 0 });
  expect(more).not.toHaveBeenCalled();
  expect(bucket.list).toHaveBeenCalledTimes(1);
});

it('moves past a quarter it already used up without calling the archive unreadable', async () => {
  const { put, reader } = packFixture();
  const used = put(start) + '.manifest.json', later = start + 15 * minute;
  for (let i = 0; i < 501; i++) put(later + i * 1000);
  const range = { from: start, to: later + 500_000 };
  const step = await reader.step(range, { ...originalsCursor(range), after: used }, performance.now() + 15_000, () => true);
  expect(step.error).toBeUndefined();
  expect(step.cursor.after).toBe(`raw/v1/${utcDate(later)}/busdv-poll/${later}-`);
});

it.each(['the pack', 'a standalone answer'])('reports a pack that no longer opens after a step ended on %s', async last => {
  const { bucket, put, pack, reader } = packFixture();
  const middle = put(start + 30_000);
  const key = pack([put(start), put(start + 60_000), put(start + 90_000)]);
  const tail = start + 120_000;
  put(tail);
  const range = { from: start, to: tail }, seen: [number, OriginalError | 'ok'][] = [];
  const stopAfter = last === 'the pack' ? start : start + 30_000;
  const first = await reader.step(range, originalsCursor(range), performance.now() + 5000, (at, value) => {
    if (at > stopAfter) return false;
    seen.push([at, typeof value === 'string' ? value : 'ok']);
    return true;
  });
  expect(first.done).toBe(false);
  if (last !== 'the pack') expect(first.cursor.after).toBe(middle + '.manifest.json');
  const read = bucket.get.getMockImplementation()!;
  bucket.get.mockImplementation(async name => name === key ? null : read(name));
  // Two more steps with the pack still gone: the loss is reported once, never skipped and never repeated.
  const second = await reader.step(range, first.cursor, performance.now() + 5000, (at, value) => {
    if (at === tail) return false;
    seen.push([at, typeof value === 'string' ? value : 'ok']);
    return true;
  });
  const third = await reader.step(range, second.cursor, performance.now() + 5000, (at, value) => {
    seen.push([at, typeof value === 'string' ? value : 'ok']);
    return true;
  });
  expect(third.done).toBe(true);
  expect(seen.filter(([, value]) => value === 'bundle-missing')).toHaveLength(1);
  expect(seen.filter(([, value]) => value === 'ok').map(([at]) => at)).toEqual([start, start + 30_000, tail]);
  expect(seen.map(([at]) => at)).toEqual([...seen.map(([at]) => at)].sort());
});

it('hands out an answer once when two packs and a single file hold it', async () => {
  const { put, pack, saved, reader } = packFixture();
  const times = [start, start + 30_000, start + 60_000];
  pack([put(times[0]!), put(times[1]!)]);
  pack([put(times[1]!), put(times[2]!)]);
  put(times[1]!);
  expect(saved.size).toBe(4);
  const range = { from: start, to: times[2]! }, seen: number[] = [];
  expect((await reader.step(range, originalsCursor(range), performance.now() + 5000, at => { seen.push(at); return true; })).done).toBe(true);
  expect(seen).toEqual(times);
});

it.each(['another feed', 'a wrong first time', 'a wrong last time', 'two quarters'])('refuses a pack with %s', async fault => {
  const { put, saved, reader } = packFixture();
  const second = fault === 'two quarters' ? start + 15 * minute : start + 60_000;
  const answers = [put(start), put(second)].map(key => {
    const manifest = JSON.parse(new TextDecoder().decode(saved.get(key + '.manifest.json'))) as RawPackManifest;
    return { gzip: saved.get(key)!, manifest: fault === 'another feed' ? { ...manifest, feed: 'weather-poll' } : manifest };
  });
  const bytes = packRawAnswers(answers);
  let name = rawPackName(answers, hash(bytes));
  if (fault === 'a wrong first time') name = name.replace(String(start), String(start + 1));
  if (fault === 'a wrong last time') name = name.replace(String(second), String(second + 1));
  saved.clear();
  saved.set(`raw/v1/${utcDate(start)}/busdv-poll/${name}`, bytes);
  const range = { from: start, to: start + 90_000 }, take = vi.fn((_at: number, _value: unknown) => true);
  await reader.step(range, originalsCursor(range), performance.now() + 5000, take);
  expect(take.mock.calls.map(([, value]) => value)).toEqual(['bundle-invalid']);
});
