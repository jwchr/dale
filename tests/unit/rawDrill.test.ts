import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { packRawAnswers, rawPackName } from '../../src/domain/rawPack';
// @ts-expect-error The Node CLI is an untyped JavaScript entry point.
import { drill, runRawDrillCli } from '../../scripts/raw-drill.mjs';

const day = '2026-12-25', at = Date.parse(day + 'T00:00:00Z');
const content = 'synthetic private content';
const feed = 'synthetic-feed', prefix = `raw/v1/${day}/${feed}/`;
const token = 'synthetic-reader-token', env = { DALE_READER_PORT: '12345', DALE_READER_TOKEN: token };
const manifestSuffix = '.manifest.json';
const bytes = (text: string) => new TextEncoder().encode(text);
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

function answer(receivedAt: number, text = content) {
  const raw = bytes(text), gzip = new Uint8Array(gzipSync(raw));
  const manifest = { v: 1 as const, feed, receivedAt, sha256: hash(raw), rawBytes: raw.byteLength,
    gzipSHA256: hash(gzip), gzipBytes: gzip.byteLength };
  return { manifest, gzip };
}

function archive() {
  const single = answer(at);
  const key = `${prefix}${at}-BUS-${single.manifest.sha256}.json.gz`;
  const answers = [answer(at + 30_000, ''), answer(at + 60_000), answer(at + 90_000)];
  const pack = packRawAnswers(answers), packedKey = prefix + rawPackName(answers, hash(pack));
  const entries = new Map([
    [key, single.gzip],
    [key + manifestSuffix, bytes(JSON.stringify({ ...single.manifest, label: 'BUS' }))],
    [packedKey, pack],
    [`raw/v1/${day}/ledgers/ignored.json.gz`, bytes(content)],
    [`raw/v1/${day}/static-gtfs/ignored.json.gz`, bytes(content)],
    ['raw/v1/static-index/ignored.json.gz', bytes(content)],
  ]);
  const bucket = {
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      const keys = [...entries.keys()].filter(key => key.startsWith(prefix)).sort();
      const index = Number(cursor ?? 0);
      return { keys: keys.slice(index, index + 2), cursor: index + 2 < keys.length ? String(index + 2) : undefined };
    },
    get: vi.fn(async (key: string) => entries.get(key) ?? null),
  };
  const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe('http://127.0.0.1:12345');
    expect(new Headers(init.headers).get('x-reader-token')).toBe(token);
    expect(init.redirect).toBe('error');
    if (url.pathname === '/list') {
      const { keys, cursor } = await bucket.list({ prefix: url.searchParams.get('prefix')!, cursor: url.searchParams.get('cursor') ?? undefined });
      return Response.json({ objects: keys.map(key => [key, 1]), ...(cursor ? { cursor } : {}) });
    }
    expect(url.pathname).toBe('/get');
    const value = await bucket.get(url.searchParams.get('key')!);
    return value ? new Response(value) : new Response(null, { status: 404 });
  });
  const cli = async (args = [`--days=${day}`, '--per-feed=3']) => {
    const print = vi.fn<(line: string) => void>();
    const code = await runRawDrillCli(args, env, fetcher, print);
    expect(print).toHaveBeenCalledTimes(1);
    const [line] = print.mock.calls[0]!;
    for (const secret of [prefix, content, token, key, packedKey]) expect(line).not.toContain(secret);
    return { code, report: JSON.parse(line) };
  };
  return { bucket, cli, entries, key, packedKey, answers, fetcher };
}

it('reads both archive kinds over paged localhost requests and prints only counts', async () => {
  const { cli, bucket, packedKey } = archive();
  const { code, report } = await cli();
  expect(code).toBe(0);
  expect(report).toEqual({ feeds: { [feed]: {
    single: { checked: 1, bad: 0, reasons: {} },
    packed: { checked: 3, bad: 0, reasons: {} },
  } }, reasons: {} });
  expect(bucket.get.mock.calls.filter(([key]) => key === packedKey)).toHaveLength(1);
  expect(bucket.get).toHaveBeenCalledTimes(3);
});

it('samples answers rather than whole packs and combines each day in the feed counts', async () => {
  const { bucket } = archive();
  const random = vi.fn(() => 0);
  const result = await drill({ bucket, days: [day, day, '2026-12-24'], perFeed: 1, random });
  expect(result.feeds[feed]).toMatchObject({ single: { checked: 1 }, packed: { checked: 1 } });
  expect(random).toHaveBeenCalledTimes(2);
});

it.each(['wrong byte', 'missing manifest', 'renamed file', 'empty archive', 'wrong pack hash', 'packed gzip hash'] as const)(
  'exits 1 for %s without printing keys or contents', async fault => {
    const { cli, entries, key, packedKey, answers } = archive();
    let reason;
    let kind = 'single';
    if (fault === 'wrong byte') {
      entries.get(key)![0]! ^= 1;
      reason = 'checksum-mismatch';
    } else if (fault === 'missing manifest') {
      entries.delete(key + manifestSuffix);
      reason = 'manifest-missing';
    } else if (fault === 'renamed file') {
      const renamed = key.replace(String(at), String(at + 1));
      for (const suffix of ['', manifestSuffix]) {
        entries.set(renamed + suffix, entries.get(key + suffix)!);
        entries.delete(key + suffix);
      }
      reason = 'bundle-invalid';
    } else if (fault === 'empty archive') entries.clear();
    else {
      kind = 'packed';
      reason = 'checksum-mismatch';
      if (fault === 'wrong pack hash') entries.get(packedKey)![0]! ^= 1;
      else {
        answers[0]!.manifest.gzipSHA256 = '0'.repeat(64);
        const pack = packRawAnswers(answers);
        entries.delete(packedKey);
        entries.set(prefix + rawPackName(answers, hash(pack)), pack);
      }
    }
    const result = await cli();
    expect(result.code).toBe(1);
    if (reason) expect(result.report.feeds[feed][kind]).toMatchObject({ bad: 1, reasons: { [reason]: 1 } });
    else expect(result.report).toEqual({ feeds: {}, reasons: {} });
  });

it('does not print errors or connect outside localhost on a reader failure', async () => {
  const print = vi.fn();
  const request = vi.fn(async () => { throw new Error(content); });
  const args = [`--days=${day}`, '--per-feed=3'];
  expect(await runRawDrillCli(args, { ...env, DALE_READER_PORT: 'https://invalid' }, request, print)).toBe(1);
  expect(request).not.toHaveBeenCalled();
  expect(await runRawDrillCli(args, env, request, print)).toBe(1);
  expect(print.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { feeds: {}, reasons: { 'invalid-arguments': 1 } },
    { feeds: {}, reasons: { 'reader-failed': 1 } },
  ]);
});

it('refuses a listing whose rows are bare keys instead of skipping them', async () => {
  const { cli, fetcher, key } = archive();
  const answered = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => url.pathname === '/list'
    ? Response.json({ objects: [[key, 1], `${prefix}${at + 1}-${'b'.repeat(64)}.json.gz`] }) : answered(url, init));
  expect(await cli([`--days=${day}`, '--per-feed=all'])).toEqual({ code: 1, report: { feeds: {}, reasons: { 'reader-failed': 1 } } });
});

it('stops reading an object that is far larger than any saved answer', async () => {
  const { cli, fetcher, key } = archive();
  const answered = fetcher.getMockImplementation()!;
  let sent = 0;
  fetcher.mockImplementation(async (url, init) => url.searchParams.get('key') !== key ? answered(url, init)
    : new Response(new ReadableStream({ pull(controller) {
      if (sent >= 200_000_000) return controller.close();
      sent += 4_000_000;
      controller.enqueue(new Uint8Array(4_000_000));
    } })));
  const { code, report } = await cli();
  expect(code).toBe(1);
  expect(report.feeds[feed].single).toMatchObject({ bad: 1, reasons: { 'reader-failed': 1 } });
  expect(sent).toBeLessThan(80_000_000);
});

it('reports an empty object as damaged, not as a reader failure', async () => {
  const { cli, fetcher, key } = archive();
  const answered = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(async (url, init) => url.searchParams.get('key') === key ? new Response(null) : answered(url, init));
  const { code, report } = await cli();
  expect(code).toBe(1);
  expect(report.feeds[feed].single.bad).toBe(1);
  expect(Object.keys(report.feeds[feed].single.reasons)).toEqual(['bundle-invalid']);
});

it('checks every answer of the one feed asked for', async () => {
  const { cli, entries, fetcher } = archive();
  const at30 = Array.from({ length: 30 }, (_, i) => answer(at + 15 * 60_000 + i * 30_000, `answer ${i}`));
  const pack = packRawAnswers(at30);
  entries.set(prefix + rawPackName(at30, hash(pack)), pack);
  const other = prefix.replace(feed, 'other-feed') + `${at}-${'a'.repeat(64)}.json.gz`;
  entries.set(other, bytes(content));
  const { code, report } = await cli([`--days=${day}`, '--per-feed=all', `--feed=${feed}`]);
  expect(code).toBe(0);
  expect(report.feeds).toEqual({ [feed]: { single: { checked: 1, bad: 0, reasons: {} }, packed: { checked: 33, bad: 0, reasons: {} } } });
  expect(fetcher.mock.calls.some(([url]) => url.searchParams.get('key')?.startsWith(other))).toBe(false);
  expect((await cli([`--days=${day}`, '--per-feed=all'])).code).toBe(1);
  // A feed name with a typing mistake checks nothing, which is a failure.
  expect((await cli([`--days=${day}`, '--per-feed=all', '--feed=weather-pol'])).code).toBe(1);
  expect((await cli([`--days=${day}`, '--per-feed=all', '--feed=../x'])).report.reasons).toEqual({ 'invalid-arguments': 1 });
});

it('refuses a manifest that asks for more memory than any saved answer needs', async () => {
  const { bucket, entries, key } = archive();
  const manifest = JSON.parse(new TextDecoder().decode(entries.get(key + manifestSuffix)));
  const raw = new Uint8Array(64_000_001), gzip = new Uint8Array(gzipSync(raw));
  const name = `${prefix}${at}-BUS-${hash(raw)}.json.gz`;
  entries.clear();
  entries.set(name, gzip);
  entries.set(name + manifestSuffix, bytes(JSON.stringify({ ...manifest, sha256: hash(raw), rawBytes: raw.byteLength,
    gzipSHA256: hash(gzip), gzipBytes: gzip.byteLength })));
  expect((await drill({ bucket, days: [day], perFeed: 1 })).feeds[feed].single).toMatchObject({ bad: 1, reasons: { 'bundle-invalid': 1 } });
});
