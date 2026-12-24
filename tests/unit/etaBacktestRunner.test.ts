import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import type { Dataset } from '../../src/domain/types';
import { runEtaBacktest, scheduleArchiveKey, type EtaBacktestReader } from '../../scripts/eta-backtest-core';

const from = '2026-11-09', to = '2026-11-10', serviceDate = '20261109';
const midnight = Date.parse(to + 'T00:00:00Z');
const hash = (body: string | Uint8Array) => createHash('sha256').update(body).digest('hex');
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
const gzip = (body: Uint8Array) => new Uint8Array(gzipSync(body));
const commonLat = 12.34567, middleLon = 23.1334;
const tripId = 'synthetic-private-trip';
const vehicleId = 'synthetic-private-vehicle';
const stopId = 'synthetic-private-stop';
const stopCall = { status: 'stopped_at', stopId, stopIndex: 1 };

function fixture(version: string, time = 18 * 3600 + 55 * 60): Dataset {
  return {
    meta: { feedVersion: version, demo: false, source: 'Synthetic', timezone: 'America/New_York', builtAt: from },
    routes: ['165T', '166'].map(shortName => ({ id: shortName, shortName, longName: '' })),
    stops: ['start', stopId, 'end'].map((id, i) => ({ id, name: id, lat: commonLat, lon: 23.1234 + i * 0.01 })),
    patterns: ['165T', '166'].map(routeId => ({ id: routeId, routeId, directionId: 0, headsign: 'End', stopIds: ['start', stopId, 'end'] })),
    trips: [tripId, 'synthetic-second-trip'].map((id, i) => ({
      id, patternId: i === 0 ? '165T' : '166', serviceId: 'weekdays', times: [time - 600, time, time + 600],
    })),
    calendars: { weekdays: { start: '20261101', end: '20261130', days: [true, true, true, true, true, false, false], added: [], removed: [] } },
  };
}

function record(observedAt: number, lon: number, call?: typeof stopCall, trip = tripId, date = serviceDate) {
  return { observation: { observedAt, tripInstanceId: `${trip}@${date}`, vehicleId, lat: commonLat, lon, stopCall: call } };
}

function fakeArchive() {
  const objects = new Map<string, Uint8Array>();
  const missing = new Set<string>();
  const calls: string[] = [];
  const paging = { size: 1000 };
  const reader: EtaBacktestReader = {
    async list(prefix, cursor) {
      calls.push(prefix);
      const all = [...objects].filter(([key]) => key.startsWith(prefix)).reverse().map(([key, bytes]) => [key, bytes.length] as const);
      const start = Number(cursor ?? 0), end = start + paging.size;
      return { objects: all.slice(start, end), ...(end < all.length ? { cursor: String(end) } : {}) };
    },
    async get(key) {
      calls.push(key);
      return missing.has(key) ? undefined : objects.get(key);
    },
  };
  function seal(raw: Uint8Array, prefix: string, kind: string, feedVersion: string, attempt?: number, contextManifestKey?: string) {
    const rawSHA256 = hash(raw), compressed = gzip(raw);
    const key = prefix + rawSHA256 + '.json.gz', receipt = key + '.manifest.json';
    const manifest = {
      v: 1, kind, feedVersion, attempt, contextManifestKey,
      rawSHA256, rawBytes: raw.length, gzipSHA256: hash(compressed), gzipBytes: compressed.length,
    };
    objects.set(key, compressed);
    objects.set(receipt, encode(manifest));
    return { key, receipt, rawSHA256, manifest, raw };
  }
  function schedule(version = 'synthetic-v1', time?: number) {
    const saved = seal(encode(fixture(version, time)), `v1/schedules/${hash(version).slice(0, 24)}/`, 'schedule', version);
    return { ...saved, contextKey: `${version}:${saved.rawSHA256}`, version };
  }
  function batch(attempt: number, context: ReturnType<typeof schedule>, records = [record(attempt, middleLon, stopCall)], raw?: Uint8Array) {
    const body = raw ?? encode({ v: 2, records, receivedAt: attempt, quality: {}, feedVersion: context.version, contextKey: context.contextKey });
    const day = new Date(attempt).toISOString().slice(0, 10);
    return seal(body, `v1/${day}/batches/${attempt}-`, 'batch', context.version, attempt, context.receipt);
  }
  return { reader, objects, missing, calls, paging, schedule, batch };
}

it('matches the archive schedule key format for a fixed feed version and raw digest', async () => {
  const version = 'synthetic-version-é';
  const rawHash = '0123456789abcdef'.repeat(4);
  const versionHash = createHash('sha256').update(version, 'utf8').digest('hex').slice(0, 24);
  expect(await scheduleArchiveKey(version, rawHash)).toBe(`v1/schedules/${versionHash}/${rawHash}.json.gz`);
});

it('orders UTC days and attempts, carries one GPS bracket across batches, and scores only aggregates', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  const first = archive.batch(midnight - 60_000, context, [
    record(midnight - 60_000, 23.1314),
    record(midnight - 180_000, middleLon, stopCall, 'synthetic-second-trip'),
    record(midnight - 60_000, middleLon, stopCall, 'synthetic-unknown-trip'),
  ]);
  const second = archive.batch(midnight + 60_000, context, [record(midnight + 60_000, 23.1354)]);
  const third = archive.batch(midnight + 120_000, context, [record(midnight + 120_000, 23.1374)]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(archive.calls).toEqual([
    `v1/${from}/batches/`, first.receipt, first.key, context.receipt, context.key,
    `v1/${to}/batches/`, second.receipt, second.key, third.receipt, third.key,
  ]);
  expect(report).toMatchObject({
    daysRead: 2, objectsRead: 8, reads: 10, eventsCounted: 2, eventsSkipped: { 'unknown-trip': 1 },
    // The one bracketed pass sits 60 seconds from each fix: a 120 second bracket, so it is not tight.
    windows: { share: 0.5, tightShare: 0, medianSeconds: 60, p90Seconds: 60, bracketMedianSeconds: 120, bracketP90Seconds: 120 },
  });
  for (const { all, bracketed } of Object.values(report.scores)) {
    expect(all.allRoutes.scores[0]).toMatchObject({ predicted: 2, mae: 210, medianAbs: 210, p90Abs: 282, coverage80: null });
    expect(all.allRoutes.scores[1]).toMatchObject({ predicted: 0, abstained: 2, mae: null });
    expect(all.byRoute['165T']?.scores[0]).toMatchObject({ predicted: 1, mae: 300 });
    expect(all.byRoute['166']?.scores[0]).toMatchObject({ predicted: 1, mae: 120 });
    expect(bracketed.allRoutes.scores[0]).toMatchObject({ predicted: 1, mae: 300, medianAbsBest: 240, medianAbsWorst: 360 });
    expect(bracketed.byRoute['166']?.scores[0]).toMatchObject({ predicted: 0, mae: null });
  }
  const json = JSON.stringify(report);
  for (const sentinel of [tripId, `${tripId}@${serviceDate}`, 'synthetic-unknown-trip', vehicleId, stopId, first.key,
    String(commonLat), '23.1314', '23.1354', String(midnight), String(midnight - 60_000), String(midnight + 60_000)]) {
    expect(json).not.toContain(sentinel);
  }
});

it('reports GPS window percentiles and keeps a 60 second whole bracket in tight scores but not a 62 second one', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  // Both buses pass the stop halfway between their fixes: 30 + 30 seconds, and 31 + 31 seconds.
  archive.batch(midnight - 30_000, context, [
    record(midnight - 30_000, 23.1314),
    record(midnight - 32_000, 23.1314, undefined, 'synthetic-second-trip'),
  ]);
  archive.batch(midnight + 30_000, context, [
    record(midnight + 30_000, 23.1354),
    record(midnight + 30_000, 23.1354, undefined, 'synthetic-second-trip'),
  ]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.windows).toEqual({ share: 1, tightShare: 0.5, medianSeconds: 30.5, p90Seconds: 30.9, bracketMedianSeconds: 61, bracketP90Seconds: 61.8 });
  for (const { bracketed, tight } of Object.values(report.scores)) {
    expect(bracketed.allRoutes.scores[0]).toMatchObject({ predicted: 2 });
    expect(tight.allRoutes.scores[0]).toMatchObject({ predicted: 1, mae: 300 });
    expect(tight.byRoute['165T']?.scores[0]).toMatchObject({ predicted: 1, mae: 300 });
    expect(tight.byRoute['166']?.scores[0]).toMatchObject({ predicted: 0, mae: null });
  }
});

it('reports pairwise comparisons for each route and all routes in every score block', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  for (const day of ['09', '10', '11', '12', '13', '16']) {
    const scheduled = Date.parse(`2026-11-${day}T23:55:00Z`);
    const observed = scheduled + (day === '16' ? 100_000 : 80_000);
    archive.batch(observed + 10_000, context, [
      record(observed - 10_000, 23.1314, undefined, tripId, '202611' + day),
      record(observed + 10_000, 23.1354, undefined, tripId, '202611' + day),
      ...(day === '09' ? [record(observed, middleLon, stopCall, 'synthetic-second-trip')] : []),
    ]);
  }
  const report = await runEtaBacktest(archive.reader, from, '2026-11-16');
  const comparisons = [
    { a: 'schedule', b: 'recent20', better: 'recent20' },
    { a: 'schedule', b: 'allHistory', better: 'allHistory' },
    { a: 'recent20', b: 'allHistory', better: null },
  ];
  for (const groups of Object.values(report.scores)) {
    for (const block of Object.values(groups)) {
      expect(block.allRoutes.comparisons).toEqual(comparisons);
      expect(block.byRoute['165T']?.comparisons).toEqual(comparisons);
      expect(block.byRoute['166']?.comparisons).toEqual(comparisons.map(pair => ({ ...pair, better: null })));
    }
  }
});

it.each(['gzip digest', 'gzip size', 'raw digest', 'raw size'] as const)('skips a batch with a mismatched %s', async mismatch => {
  const archive = fakeArchive(), receipt = archive.batch(midnight, archive.schedule());
  const manifest = { ...receipt.manifest };
  if (mismatch === 'gzip digest') {
    // Change the gzip OS header byte. The stream still decompresses to exactly the same data.
    const bytes = archive.objects.get(receipt.key)!;
    bytes[9] = bytes[9]! ^ 1;
  } else if (mismatch === 'gzip size') manifest.gzipBytes++;
  else if (mismatch === 'raw size') manifest.rawBytes++;
  else {
    const altered = new TextEncoder().encode(new TextDecoder().decode(receipt.raw).replace(vehicleId, vehicleId.toUpperCase()));
    const bytes = gzip(altered);
    manifest.gzipBytes = bytes.length;
    manifest.gzipSHA256 = hash(bytes);
    archive.objects.set(receipt.key, bytes);
  }
  archive.objects.set(receipt.receipt, encode(manifest));
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report.objectsSkipped['manifest-mismatch']).toBe(1);
  expect(report.eventsCounted).toBe(0);
});

it.each(['key', 'receipt'] as const)('counts a missing batch %s', async missing => {
  const archive = fakeArchive(), batch = archive.batch(midnight, archive.schedule());
  archive.missing.add(batch[missing]);
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report.objectsSkipped.missing).toBe(1);
  expect(report.eventsCounted).toBe(0);
});

it('counts verified bytes that cannot be decoded', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  archive.batch(midnight, context, [], new TextEncoder().encode('{'));
  const attempt = midnight + 60_000;
  const invalidUtf8 = encode({ v: 2, receivedAt: attempt, quality: {}, feedVersion: context.version, contextKey: context.contextKey,
    records: [record(attempt, middleLon, stopCall)], unused: '!' });
  invalidUtf8[invalidUtf8.indexOf(0x21)] = 0xff;
  archive.batch(attempt, context, [], invalidUtf8);
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report.objectsSkipped.undecodable).toBe(2);
  expect(report.eventsCounted).toBe(0);
});

it('skips an attempt with two different original batch keys', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  archive.batch(midnight, context);
  archive.batch(midnight, context, [record(midnight, middleLon, stopCall, 'synthetic-second-trip')]);
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report).toMatchObject({ objectsRead: 0, eventsCounted: 0, objectsSkipped: { 'manifest-mismatch': 1 } });
});

it('uses each batch’s own verified schedule and counts a missing schedule separately', async () => {
  const archive = fakeArchive();
  const older = archive.schedule('old-version', 18 * 3600 + 56 * 60), newer = archive.schedule('new-version');
  const missing = archive.schedule('unknown-version');
  archive.missing.add(missing.receipt);
  archive.batch(midnight, older);
  archive.batch(midnight + 60_000, newer, [record(midnight + 60_000, middleLon, stopCall, 'synthetic-second-trip')]);
  archive.batch(midnight + 120_000, missing);
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report.objectsSkipped['unknown-schedule']).toBe(1);
  expect(report.eventsCounted).toBe(2);
  expect(report.scores.cell.all.byRoute['165T']?.scores[0]?.mae).toBe(240);
  expect(report.scores.cell.all.byRoute['166']?.scores[0]?.mae).toBe(360);
});

it('counts both list and get against the read cap and keeps completed batches', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  archive.batch(midnight, context);
  const second = archive.batch(midnight + 60_000, context, [record(midnight + 60_000, middleLon, stopCall, 'synthetic-second-trip')]);
  const report = await runEtaBacktest(archive.reader, to, to, { readCap: 6 });
  expect(report).toMatchObject({ stopped: 'read-cap', reads: 6, daysRead: 1, objectsRead: 5, eventsCounted: 1 });
  expect(archive.calls).toHaveLength(6);
  expect(archive.calls.at(-1)).toBe(second.receipt);
  const finished = await runEtaBacktest(archive.reader, to, to, { readCap: 7 });
  expect(finished).not.toHaveProperty('stopped');
  expect(finished.eventsCounted).toBe(2);
  archive.calls.length = 0;
  const zero = await runEtaBacktest(archive.reader, to, to, { readCap: 0 });
  expect(zero).toMatchObject({ stopped: 'read-cap', reads: 0, eventsCounted: 0,
    windows: { tightShare: null, bracketMedianSeconds: null, bracketP90Seconds: null } });
  expect(archive.calls).toEqual([]);
});

it('counts every page of a long listing against the read cap', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  archive.batch(midnight, context);
  archive.paging.size = 1;
  const whole = await runEtaBacktest(archive.reader, to, to);
  // Two keys under the day's prefix (batch and manifest) are two list pages, then four object reads.
  expect(whole).toMatchObject({ reads: 6, daysRead: 1, objectsRead: 4, eventsCounted: 1 });
  expect(whole).not.toHaveProperty('stopped');
  archive.calls.length = 0;
  const capped = await runEtaBacktest(archive.reader, to, to, { readCap: 1 });
  expect(capped).toMatchObject({ stopped: 'read-cap', reads: 1, daysRead: 0, objectsRead: 0, eventsCounted: 0 });
  expect(archive.calls).toHaveLength(1);
});

it('rejects invalid UTC dates before reading', async () => {
  const archive = fakeArchive();
  await expect(runEtaBacktest(archive.reader, '2026-11-31', '2026-12-01')).rejects.toThrow('inclusive UTC date range');
  expect(archive.calls).toEqual([]);
});

const repo = fileURLToPath(new URL('../../', import.meta.url));
const cli = join(repo, 'scripts/eta-backtest.mjs');
const mockedFetch = (body: string) => `data:text/javascript,${encodeURIComponent('globalThis.fetch = async (url, options) => {' + body + '}')}`;
const forbiddenFetch = mockedFetch('throw new Error("Unexpected request in guard test");');
function runCli(base: string, out: string, preload = forbiddenFetch) {
  return spawnSync(process.execPath, ['--import', preload, cli, '--from', to, '--to', to, '--out', out],
    { cwd: repo, env: { ...process.env, ETA_BACKTEST_READER: base }, encoding: 'utf8', timeout: 10_000 });
}

it('refuses a non-local reader before trying to fetch', () => {
  const run = runCli('http://localhost.example.test:8787', join(tmpdir(), 'unused-backtest-output.json'));
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Set ETA_BACKTEST_READER to an HTTP(S) URL on 127.0.0.1 or localhost.');
  expect(run.stdout).toBe('');
});

it('refuses output inside the repository through both direct and symlinked paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-guard-'));
  try {
    const alias = join(dir, 'alias');
    await symlink(repo, alias, 'dir');
    for (const root of [repo, join(repo, 'nonexistent-output-dir'), alias]) {
      const run = runCli('http://localhost:8787', join(root, 'unused-backtest-output.json'));
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('Choose an --out file outside this git repository.');
      expect(run.stdout).toBe('');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('runs via the installed TypeScript loader and writes a count-only report using stubbed HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-report-'));
  try {
    const key = `v1/${to}/batches/${midnight}-${'a'.repeat(64)}.json.gz`;
    const preload = mockedFetch(`
      if (url.hostname !== '127.0.0.1' || options.redirect !== 'error') throw new Error('Unexpected reader request');
      if (url.pathname === '/list' && url.searchParams.get('prefix') === 'v1/${to}/batches/') return Response.json({ objects: [['${key}', 123]] });
      if (url.pathname === '/get' && url.searchParams.get('key') === '${key}.manifest.json') return new Response(null, { status: 404 });
      throw new Error('Unexpected reader request');
    `);
    const out = join(dir, 'report.json');
    const run = runCli('http://127.0.0.1:8787', out, preload);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe('1 UTC days listed, 2 reads, 0 arrivals.');
    const text = await readFile(out, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ daysRead: 1, objectsRead: 1, objectsSkipped: { missing: 1 } });
    expect(text).not.toContain(key);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
