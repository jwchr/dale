import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

function record(observedAt: number, lon: number, call?: typeof stopCall, trip = tripId, date = serviceDate, vehicle = vehicleId) {
  return { observation: { observedAt, tripInstanceId: `${trip}@${date}`, vehicleId: vehicle, lat: commonLat, lon, stopCall: call } };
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
  function schedule(version = 'synthetic-v1', time?: number, adjust?: (dataset: Dataset) => void) {
    const dataset = fixture(version, time);
    adjust?.(dataset);
    const saved = seal(encode(dataset), `v1/schedules/${hash(version).slice(0, 24)}/`, 'schedule', version);
    return { ...saved, contextKey: `${version}:${saved.rawSHA256}`, version };
  }
  function batch(attempt: number, context: ReturnType<typeof schedule>, records = [record(attempt, middleLon, stopCall)], raw?: Uint8Array,
    extra?: { tripChanges: unknown[]; omissionReason?: string }) {
    const body = raw ?? encode({ v: 2, records, receivedAt: attempt, quality: {}, feedVersion: context.version, contextKey: context.contextKey, ...extra });
    const day = new Date(attempt).toISOString().slice(0, 10);
    return seal(body, `v1/${day}/batches/${attempt}-`, 'batch', context.version, attempt, context.receipt);
  }
  return { reader, objects, missing, calls, paging, schedule, batch };
}

const secondTrip = 'synthetic-second-trip';
const liveChange = (observedAt: number, change: object, trip = tripId, date = serviceDate) =>
  ({ tripInstanceId: `${trip}@${date}`, observedAt, ...change });
const prediction = (observedAt: number, at: number, kind = 'arrival', stopIndex = 1) => ({ observedAt, at, kind, stopIndex });

function extendLine(dataset: Dataset, stopCount: number) {
  const pattern = dataset.patterns[0]!, trip = dataset.trips[0]!;
  for (let index = 3; index < stopCount; index++) {
    const id = `synthetic-stop-${index}`;
    dataset.stops.push({ id, name: id, lat: commonLat, lon: 23.1234 + index * 0.01 });
    pattern.stopIds.push(id);
    trip.times.push(trip.times.at(-1)! + 120);
  }
}

it('scores the bus that ran more stops when another bus reports one fix ahead of it', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => extendLine(ds, 4));
  const other = 'synthetic-ahead';
  const at = midnight - 300_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0], [2, 300, 0], [3, 300, 1]] })] });
  archive.batch(midnight + 30_000, context, [
    record(midnight + 30_000, 23.1314), record(midnight + 30_000, 23.1534, undefined, tripId, serviceDate, other),
  ]);
  archive.batch(midnight + 90_000, context, [record(midnight + 90_000, 23.1354)]);
  archive.batch(midnight + 210_000, context, [record(midnight + 210_000, 23.1434)]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.eventsCounted).toBe(3);
  expect(report.njtEstimates.betweenFixes.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 60 });
  expect(report.njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 210, kinds: { arrival: 1, departure: 0 } });
  expect(report.njtEstimates.all.allRoutes[5]).toMatchObject({ scored: 2, abstained: { none: 0 } });
});

it('uses the winning bus own cutoff even when both buses pass in the same batch', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => extendLine(ds, 4));
  const revisedAt = midnight + 30_000, cutoff = midnight + 60_000;
  const first = record(midnight, middleLon, undefined, tripId, serviceDate, 'synthetic-ahead');
  archive.batch(revisedAt, context, [], undefined, { tripChanges: [liveChange(revisedAt, { predictionRows: [[1, 300, 0]] })] });
  archive.batch(cutoff, context, [], undefined, { tripChanges: [liveChange(cutoff, { predictionRows: [[1, 600, 0]] })] });
  archive.batch(midnight + 180_000, context, [record(cutoff, 23.1314), record(midnight + 180_000, 23.1354), first]);
  archive.batch(midnight + 300_000, context, [record(midnight + 300_000, 23.1434)]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.eventsCounted).toBe(2);
  expect(report.scores.cell.all.atStop.allRoutes.scores[0]).toMatchObject({ predicted: 2, medianAbs: 150 });
  expect(report.njtEstimates.betweenFixes.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: -210 });
  expect(report.njtEstimates.betweenFixes.allRoutes[10]).toMatchObject({ scored: 0, abstained: { 'skipped-over': 1, none: 0 } });
});

it('breaks a tie by earliest pass with a stable result when records arrive in reverse order', async () => {
  async function run(reverse: boolean, simultaneous: boolean) {
    const archive = fakeArchive(), context = archive.schedule();
    const at = midnight - 300_000;
    archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0]] })] });
    const other = 'synthetic-tie-bus';
    const records = [record(midnight + 30_000, middleLon),
      record(midnight + (simultaneous ? 0 : 60_000), 23.1314, undefined, tripId, serviceDate, other),
      record(midnight + (simultaneous ? 60_000 : 120_000), 23.1354, undefined, tripId, serviceDate, other)];
    archive.batch(midnight + 120_000, context, reverse ? records.reverse() : records);
    return (await runEtaBacktest(archive.reader, from, to)).njtEstimates;
  }
  for (const reverse of [false, true]) {
    const earliest = await run(reverse, false);
    expect(earliest.atStop.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 30 });
    expect(earliest.betweenFixes.allRoutes[5]!.scored).toBe(0);
  }
  const simultaneous = await run(false, true);
  expect(simultaneous.all.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 30 });
  expect(await run(true, true)).toEqual(simultaneous);
});

it('scores a later bus on a route with no accepted delay-history pass', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-slow-trip', undefined, ds => {
    ds.trips[0]!.times[0] = ds.trips[0]!.times[1]! - 7200;
  });
  const accepted = midnight - 3_890_000, early = accepted - 20_000, published = accepted - 300_000;
  archive.batch(published, context, [], undefined, { tripChanges: [liveChange(published, { predictionRows: [[1, 300, 0]] })] });
  archive.batch(accepted, context, [record(accepted, middleLon), record(early, middleLon, undefined, tripId, serviceDate, 'synthetic-too-early')]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.eventsCounted).toBe(0);
  expect(report.eventsSkipped).toEqual({ 'implausible-delay': 1 });
  expect(report.njtEstimates.atStop.byRoute['165T']?.[5]).toMatchObject({ scored: 1, medianSeconds: 0 });
});

async function twoRuns(secondStops: number, ofTrips = 1, called = false, outside = 0) {
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => {
    extendLine(ds, 7);
    ds.routes.push({ id: 'outside', shortName: '1', longName: '' });
    ds.patterns.push({ ...ds.patterns[1]!, id: 'outside', routeId: 'outside' });
    for (let i = 0; i < ofTrips - 1; i++) ds.trips.push({ ...ds.trips[1]!, id: `synthetic-count-${i}` });
    for (let i = 0; i < outside; i++) ds.trips.push({ ...ds.trips[1]!, id: `synthetic-outside-${i}`, patternId: 'outside' });
  });
  const at = midnight - 300_000;
  const others = [...Array.from({ length: ofTrips - 1 }, (_, i) => `synthetic-count-${i}`), ...Array.from({ length: outside }, (_, i) => `synthetic-outside-${i}`)];
  archive.batch(at, context, others.map(id => record(at, middleLon, undefined, id)), undefined, {
    tripChanges: [liveChange(at, { predictionRows: Array.from({ length: 6 }, (_, i) => [i + 1, 300, 0]) })],
  });
  if (called) archive.batch(midnight - 60_000, context, [record(midnight - 60_000, 0, stopCall, tripId, serviceDate, '')]);
  for (let index = 1; index <= 6; index++) {
    const winnerAt = midnight + (index - 1) * 120_000, otherAt = winnerAt + 10_000, lon = 23.1234 + index * 0.01;
    archive.batch(winnerAt, context, [record(winnerAt, lon)]);
    if (index <= secondStops) archive.batch(otherAt, context, [record(otherAt, lon, undefined, tripId, serviceDate, 'synthetic-other-run')]);
  }
  return { archive, context, report: await runEtaBacktest(archive.reader, from, to) };
}

it.each([[4, 6, 0], [5, 0, 1]])('uses distinct at-stop passes to apply the exclusion at %i stops', async (stops, scored, excluded) => {
  const { report } = await twoRuns(stops);
  expect(report.eventsCounted).toBe(6);
  expect(report.tripsWithMultipleVehicles).toBe(1);
  expect(report.multiVehicleTrips).toEqual({ trips: excluded, ofTrips: 1, share: excluded });
  expect(report.njtEstimates.multiVehicleTripsExcluded).toBe(excluded);
  expect(report.njtEstimates.all.allRoutes[5]!.scored).toBe(scored);
  expect(JSON.stringify(report)).not.toContain('synthetic-other-run');
});

it('counts the stops each bus passed even where a stop call decides the arrival (CodeRabbit, #618)', async () => {
  const { report: two } = await twoRuns(5, 1, true);
  expect(two.eventsCounted).toBe(6);
  expect(two.njtEstimates.multiVehicleTripsExcluded).toBe(1);
  expect(two.njtEstimates.all.allRoutes[5]!.scored).toBe(0);
  // With one bus the stop call still decides that stop, and the stop is scored once.
  const { report: one } = await twoRuns(0, 1, true);
  expect(one.njtEstimates.multiVehicleTripsExcluded).toBe(0);
  expect(one.njtEstimates.stopCall.allRoutes[5]!.scored).toBe(1);
  expect(one.njtEstimates.all.allRoutes[5]!.scored).toBe(6);
});

it('leaves days that were only partly read out of the overall share and reports each scored day separately', async () => {
  const { archive, context } = await twoRuns(5);
  const at = midnight + 86_400_000;
  archive.batch(at, context, [record(at, middleLon, undefined, tripId, '20261110')]);
  // The first folder holds the first trip's estimates, but the UTC range still covers both service spans.
  const full = await runEtaBacktest(archive.reader, from, '2026-11-11');
  expect(full.multiVehicleTripsByServiceDay).toEqual({
    '2026-11-09': { trips: 1, ofTrips: 1, share: 1 },
    '2026-11-10': { trips: 0, ofTrips: 1, share: 0 },
  });
  const partial = await runEtaBacktest(archive.reader, to, '2026-11-11');
  expect(partial.multiVehicleTrips).toEqual({ trips: 0, ofTrips: 1, share: 0 });
  expect(partial).not.toHaveProperty('claimBlocked');
  expect(partial.multiVehicleTripsByServiceDay).toEqual({ '2026-11-10': { trips: 0, ofTrips: 1, share: 0 } });
  expect(partial.njtEstimates.multiVehicleTripsExcluded).toBe(0);
});

it('blocks the claim only when the share of excluded trips exceeds five percent', async () => {
  const { report: boundary } = await twoRuns(5, 20);
  expect(boundary.multiVehicleTrips).toEqual({ trips: 1, ofTrips: 20, share: 0.05 });
  expect(boundary).not.toHaveProperty('claimBlocked');
  const { report: blocked } = await twoRuns(5, 19);
  expect(blocked.multiVehicleTrips).toEqual({ trips: 1, ofTrips: 19, share: 1 / 19 });
  expect(blocked.claimBlocked).toBe('multi-vehicle');
});

it('keeps trips outside the corridor from thinning out the excluded share (Neon, #618)', async () => {
  const { report } = await twoRuns(5, 2, false, 90);
  expect(report.multiVehicleTrips).toEqual({ trips: 1, ofTrips: 2, share: 0.5 });
  expect(report.claimBlocked).toBe('multi-vehicle');
});

it('blocks the claim for one bad day whatever the other days hold (Neon, #618)', async () => {
  // One bad day in many good ones: 1 of 21 trips overall is under the limit, 1 of 1 on that day is not.
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => {
    extendLine(ds, 7);
    for (let i = 0; i < 20; i++) ds.trips.push({ ...ds.trips[1]!, id: `synthetic-good-${i}` });
  });
  for (let index = 1; index <= 6; index++) {
    const at = midnight + index * 120_000, lon = 23.1234 + index * 0.01;
    archive.batch(at, context, [record(at, lon), record(at, lon, undefined, tripId, serviceDate, 'synthetic-other-run')]);
  }
  const next = midnight + 86_400_000;
  archive.batch(next, context, Array.from({ length: 20 }, (_, i) => record(next, middleLon, undefined, `synthetic-good-${i}`, '20261110')));
  const report = await runEtaBacktest(archive.reader, from, '2026-11-11');
  expect(report.multiVehicleTrips).toEqual({ trips: 1, ofTrips: 21, share: 1 / 21 });
  expect(report.claimBlocked).toBe('multi-vehicle');
});

it('scores the winning bus at a stop another bus called first (Neon, #618)', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => extendLine(ds, 7));
  const at = midnight - 300_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0]] })] });
  archive.batch(midnight + 100_000, context, [
    record(midnight, 0, stopCall, tripId, serviceDate, 'synthetic-wrong-bus'), record(midnight + 100_000, middleLon),
  ]);
  for (let index = 2; index <= 6; index++) {
    const passedAt = midnight + 100_000 + (index - 1) * 120_000;
    archive.batch(passedAt, context, [record(passedAt, 23.1234 + index * 0.01)]);
  }
  const { njtEstimates } = await runEtaBacktest(archive.reader, from, to);
  expect(njtEstimates.stopCall.allRoutes[5]!.scored).toBe(0);
  expect(njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 100 });
});

it('keeps a busless stop call alongside the winning bus using the existing first report at a stop', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-longer', undefined, ds => extendLine(ds, 4));
  const at = midnight - 300_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0], [2, 300, 0]] })] });
  archive.batch(midnight, context, [record(midnight, 0, stopCall, tripId, serviceDate, '')]);
  archive.batch(midnight + 60_000, context, [record(midnight + 60_000, middleLon)]);
  archive.batch(midnight + 180_000, context, [record(midnight + 180_000, 23.1434)]);
  archive.batch(midnight + 240_000, context, [record(midnight + 240_000, 0, undefined, tripId, serviceDate, 'synthetic-other-report')]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.tripsWithMultipleVehicles).toBe(1);
  expect(report.njtEstimates.stopCall.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 0 });
  expect(report.njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: 180 });
  expect(report.njtEstimates.all.allRoutes[5]!.scored).toBe(2);
});

it('keeps the first estimate in each exact window and prefers arrival over departure in either format', async () => {
  const archive = fakeArchive(), without = fakeArchive(), context = archive.schedule(), otherContext = without.schedule();
  const save = (at: number, records: ReturnType<typeof record>[], tripChanges: unknown[] = []) => {
    archive.batch(at, context, records, undefined, { tripChanges });
    without.batch(at, otherContext, records);
  };
  for (const n of [5, 10, 15, 20, 30]) {
    const at = midnight - (n + 5) * 60_000;
    // An estimate on the lower endpoint is outside the window. Later readings inside it must not replace the first.
    save(at - 1000, [], [liveChange(at - 1000, { predictionRows: [[1, (n - 1) * 60, 0]] })]);
    save(at, [], [liveChange(at, n === 10 ? { predictions: [prediction(at, at + (n - 2) * 60_000, 'departure'), prediction(at, at + n * 60_000)] }
      : { predictionRows: [[1, (n - 2) * 60, 1], [1, n * 60, 0]] }),
    liveChange(at, { predictionRows: [[1, n * 60, 1]] }, secondTrip)]);
    for (let revision = 1; revision <= 4; revision++) {
      const later = at + revision * 5000;
      save(later, [], [liveChange(later, { predictionRows: [[1, n * 60 - revision, 0]] })]);
    }
  }
  save(midnight - 30000, [record(midnight - 30000, 23.1314), record(midnight - 30000, 23.1314, undefined, secondTrip)]);
  save(midnight + 30000, [record(midnight + 30000, 23.1354), record(midnight + 30000, middleLon, undefined, secondTrip)]);
  save(midnight + 60_000, [], [liveChange(midnight + 60_000, { cancelled: true }),
    liveChange(midnight + 60_000, { skippedStops: [1] }, secondTrip)]);
  const { njtEstimates, ...legacy } = await runEtaBacktest(archive.reader, from, to);
  const { njtEstimates: _absent, ...withoutPredictions } = await runEtaBacktest(without.reader, from, to);
  expect(JSON.stringify(legacy)).toBe(JSON.stringify(withoutPredictions));
  for (const n of [5, 10, 15, 20, 30]) {
    expect(njtEstimates.betweenFixes.allRoutes[n]).toMatchObject({
      scored: 1, kinds: { arrival: 1, departure: 0 }, medianSeconds: 300, medianAbsSeconds: 300, medianAbsBest: 270, medianAbsWorst: 330,
      p90AbsSeconds: 300, within1Min: 0, within3Min: 0, earlyOver1Min: 0,
      schedule: { medianAbsSeconds: 300, clearlyBetter: null },
    });
    expect(njtEstimates.atStop.byRoute['166']![n]).toMatchObject({ scored: 1, kinds: { arrival: 0, departure: 1 }, medianSeconds: 330, medianAbsBest: null });
    expect(njtEstimates.all.allRoutes[n]).toMatchObject({ scored: 2, kinds: { arrival: 1, departure: 1 }, medianSeconds: 315 });
  }
  for (const marker of [tripId, secondTrip, vehicleId, stopId, context.key, String(midnight), String(commonLat)]) {
    expect(JSON.stringify(njtEstimates)).not.toContain(marker);
  }
});

it('uses the exact earlier fix as a strict cutoff and classifies from the latest eligible estimate', async () => {
  const archive = fakeArchive(), context = archive.schedule(), lower = midnight - 30_250;
  archive.batch(lower - 30_000, context, [], undefined, { tripChanges: [
    liveChange(lower - 30_000, { predictionRows: [[1, 360, 0]] }),
  ] });
  archive.batch(lower, context, [record(lower, 23.1314), record(lower, 23.1314, undefined, secondTrip)], undefined, { tripChanges: [
    liveChange(lower, { predictionRows: [[1, 300, 0]] }), liveChange(lower, { predictionRows: [[1, 300, 0]] }, secondTrip),
  ] });
  archive.batch(lower + 1000, context, [], undefined, { tripChanges: [liveChange(lower + 1000, { predictionRows: [[1, 230, 0]] })] });
  archive.batch(midnight + 30_000, context, [record(midnight + 30_000, 23.1354), record(midnight + 30_000, 23.1354, undefined, secondTrip)]);
  const { njtEstimates: { betweenFixes } } = await runEtaBacktest(archive.reader, from, to);
  expect(betweenFixes.byRoute['165T']![5]).toMatchObject({ scored: 0, abstained: { 'passed-first': 1, 'skipped-over': 0, none: 0 } });
  expect(betweenFixes.byRoute['166']![5]).toMatchObject({ scored: 0, abstained: { 'passed-first': 0, 'skipped-over': 0, none: 1 } });
  expect(betweenFixes.allRoutes[5]).toMatchObject({ medianSeconds: null, medianAbsSeconds: null, medianAbsBest: null, medianAbsWorst: null,
    p90AbsSeconds: null, within1Min: null, within3Min: null, earlyOver1Min: null, schedule: { medianAbsSeconds: null, clearlyBetter: null } });
});

it('distinguishes a skipped window, a bus that passed first, and missing saved estimates, including an omitted batch', async () => {
  const archive = fakeArchive(), third = 'synthetic-third-trip';
  const context = archive.schedule('synthetic-abstentions', undefined, ds => ds.trips.push({ ...ds.trips[0]!, id: third }));
  const first = midnight - 360_000, later = midnight - 180_000;
  archive.batch(first, context, [], undefined, { tripChanges: [
    liveChange(first, { predictionRows: [[1, 360, 0]] }), liveChange(first, { predictionRows: [[1, 360, 0]] }, secondTrip),
  ] });
  archive.batch(later, context, [], undefined, { tripChanges: [liveChange(later, { predictionRows: [[1, 240, 0]] })] });
  archive.batch(later + 1000, context, [], undefined, { omissionReason: 'predictions-payload-limit', tripChanges: [
    liveChange(later + 1000, {}, tripId), liveChange(later + 1000, { predictionRows: [[1, 300, 0]] }, third),
  ] });
  archive.batch(midnight, context, [tripId, secondTrip, third].map(id => record(midnight, middleLon, undefined, id)), undefined, {
    tripChanges: [liveChange(midnight, { predictionRows: [[1, 300, 0]] }, third)], // At an unbounded pass, equality still excludes it.
  });
  const { njtEstimates } = await runEtaBacktest(archive.reader, from, to);
  expect(njtEstimates.omittedBatches).toBe(1);
  expect(njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 0, abstained: { 'passed-first': 1, 'skipped-over': 1, none: 1 } });
  expect(njtEstimates.atStop.byRoute['165T']![5]!.abstained).toEqual({ 'passed-first': 0, 'skipped-over': 1, none: 1 });
});

it('drops cancelled trips and skipped stops before the pass, keeps other stops, and counts malformed rows', async () => {
  const archive = fakeArchive(), context = archive.schedule(), at = midnight - 360_000;
  archive.batch(at, context, [], undefined, { tripChanges: [
    liveChange(at, { predictionRows: [[1, 300, 0], [2, 300, 1], [-1, 300, 0], [3, 300, 0], [1, 1.5, 0], [1, -at, 0], [1, 300, 2], [1, 300]] }),
    liveChange(at, { predictions: [prediction(at, at + 300_000), prediction(at, at + 300_000, 'departure', 2),
      prediction(at, 0), prediction(at, at + 0.5), prediction(at - 1, at + 300_000), prediction(at, at + 300_000, 'departure', 1.5)] }, secondTrip),
    liveChange(at - 0.5, { predictionRows: [[1, 300, 0]] }),
  ] });
  archive.batch(at + 60_000, context, [], undefined, { tripChanges: [
    liveChange(at + 60_000, { skippedStops: [1], predictionRows: [[1, 300, 0]] }),
    liveChange(at + 60_000, { cancelled: true, predictionRows: [[1, 300, 0], [2, 300, 1]] }, secondTrip),
  ] });
  archive.batch(midnight, context, [record(midnight, middleLon), record(midnight, middleLon, undefined, secondTrip)]);
  archive.batch(midnight + 120_000, context, [record(midnight + 120_000, 23.1434), record(midnight + 120_000, 23.1434, undefined, secondTrip)]);
  const { njtEstimates } = await runEtaBacktest(archive.reader, from, to);
  expect(njtEstimates.malformedRows).toBe(11);
  expect(njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 1, abstained: { none: 3 }, kinds: { arrival: 0, departure: 1 } });
  expect(njtEstimates.atStop.byRoute['166']![5]).toMatchObject({ scored: 0, abstained: { none: 2 } });
});

it('honors skips and cancellations after the lower GPS bound but before the measured pass', async () => {
  const archive = fakeArchive(), context = archive.schedule(), at = midnight - 300_000, lower = midnight - 30_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0]] }),
    liveChange(at, { predictionRows: [[1, 300, 0]] }, secondTrip)] });
  archive.batch(lower, context, [record(lower, 23.1314), record(lower, 23.1314, undefined, secondTrip)]);
  const cancel = midnight - 5000;
  archive.batch(cancel, context, [], undefined, { omissionReason: 'predictions-payload-limit', tripChanges: [
    liveChange(cancel, { skippedStops: [1] }), liveChange(cancel, { cancelled: true }, secondTrip),
  ] });
  archive.batch(midnight + 30_000, context, [record(midnight + 30_000, 23.1354), record(midnight + 30_000, 23.1354, undefined, secondTrip)]);
  const { njtEstimates } = await runEtaBacktest(archive.reader, from, to);
  expect(njtEstimates.betweenFixes.allRoutes[5]).toMatchObject({ scored: 0, abstained: { none: 2 } });
  expect(njtEstimates.omittedBatches).toBe(1);
});

it('keeps the score and the history pass when a second vehicle reports later without passing a stop', async () => {
  const archive = fakeArchive(), context = archive.schedule(), at = midnight - 300_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0]] }),
    liveChange(at, { predictionRows: [[1, 300, 1]] }, secondTrip)] });
  archive.batch(midnight, context, [record(midnight, middleLon), record(midnight, middleLon, undefined, secondTrip)]);
  const next = midnight + 86_400_000;
  archive.batch(next, context, [record(next, 23.1374, undefined, tripId, serviceDate, 'synthetic-replacement')]);
  const report = await runEtaBacktest(archive.reader, from, '2026-11-12');
  expect(report.tripsWithMultipleVehicles).toBe(1);
  expect(report.multiVehicleTrips.trips).toBe(0);
  expect(report.njtEstimates.multiVehicleTripsExcluded).toBe(0);
  expect(report.scores.cell.all.allRoutes.scores[0]?.predicted).toBe(2);
  expect(report.njtEstimates.all.allRoutes[5]).toMatchObject({ scored: 2, kinds: { arrival: 1, departure: 1 } });
  expect(report.njtEstimates.all.byRoute['165T']![5]).toMatchObject({ scored: 1, medianSeconds: 0 });
});

it('counts a stop once when a second bus on the trip reaches it later', async () => {
  const archive = fakeArchive(), context = archive.schedule(), later = midnight + 120_000;
  archive.batch(midnight, context, [record(midnight, middleLon)]);
  const one = await runEtaBacktest(archive.reader, from, to);
  archive.batch(later, context, [record(later, middleLon, undefined, tripId, serviceDate, 'synthetic-other-bus')]);
  const two = await runEtaBacktest(archive.reader, from, to);
  expect(two.tripsWithMultipleVehicles).toBe(1);
  expect([one.eventsCounted, two.eventsCounted]).toEqual([1, 1]);
});

it('counts omitted batches and reports extra buses independently of estimate coverage', async () => {
  const archive = fakeArchive(), context = archive.schedule(), unknown = archive.schedule('synthetic-missing');
  archive.missing.add(unknown.key);
  const omitted = { omissionReason: 'predictions-payload-limit', tripChanges: [] };
  archive.batch(midnight - 60_000, unknown, [], undefined, omitted);
  archive.batch(midnight, context, [record(midnight, middleLon)], undefined, omitted);
  archive.batch(midnight + 60_000, context, [record(midnight + 60_000, 23.1374, undefined, tripId, serviceDate, 'synthetic-replacement')]);
  const full = await runEtaBacktest(archive.reader, from, to);
  expect(full.objectsSkipped['unknown-schedule']).toBe(1);
  expect(full.tripsWithMultipleVehicles).toBe(1);
  expect(full.njtEstimates).toMatchObject({ omittedBatches: 1, multiVehicleTripsExcluded: 0 });
  // The later folder alone does not cover the trip's service date, so nothing was left out of its scores.
  const partial = await runEtaBacktest(archive.reader, to, to);
  expect(partial.tripsWithMultipleVehicles).toBe(1);
  expect(partial.njtEstimates.multiVehicleTripsExcluded).toBe(0);
});

it('reports passes from explicit stop calls apart, so the groups add up to all passes', async () => {
  const archive = fakeArchive(), context = archive.schedule(), at = midnight - 300_000;
  archive.batch(at, context, [], undefined, { tripChanges: [liveChange(at, { predictionRows: [[1, 300, 0]] }),
    liveChange(at, { predictionRows: [[1, 300, 0]] }, secondTrip)] });
  archive.batch(midnight, context, [record(midnight, middleLon, stopCall), record(midnight, middleLon, undefined, secondTrip)]);
  const { njtEstimates } = await runEtaBacktest(archive.reader, from, to);
  const scored = (group: 'betweenFixes' | 'atStop' | 'stopCall' | 'all') => njtEstimates[group].allRoutes[5]!.scored;
  expect([scored('betweenFixes'), scored('atStop'), scored('stopCall'), scored('all')]).toEqual([0, 1, 1, 2]);
});

it.each([
  { date: '20261109', start: from, end: '2026-11-11', hour: 47, pass: '2026-11-11T04:00:00Z' },
  { date: '20261101', start: '2026-11-01', end: '2026-11-02', hour: 18, pass: '2026-11-01T23:00:00Z' },
])('scores only fully covered service dates, including GTFS hour $hour on $date', async ({ date, start, end, hour, pass }) => {
  const archive = fakeArchive(), at = Date.parse(pass), first = at - 360_000;
  const context = archive.schedule('synthetic-service-clock', hour * 3600, ds => {
    ds.calendars.weekdays!.added.push(date);
    // Include an early trip so starting on the late UTC folder is visibly incomplete for the overnight case.
    if (hour === 47) ds.trips[1]!.times = [6 * 3600, 7 * 3600, 8 * 3600];
    else ds.trips[1]!.times[2] = 21 * 3600;
  });
  // First observation may come many hours before the pass. The later one must not replace it.
  const initial = hour === 47 ? Date.parse(start + 'T12:00:00Z') : first;
  archive.batch(initial, context, [], undefined, { tripChanges: [liveChange(initial, { predictionRows: [[1, 300, 0]] }, tripId, date)] });
  if (hour === 47) archive.batch(first, context, [], undefined, { tripChanges: [liveChange(first, { predictionRows: [[1, 300, 0]] }, tripId, date)] });
  archive.batch(at, context, [record(at, middleLon, undefined, tripId, date)]);
  const incompleteFolder = hour === 47 ? end : start;
  const incomplete = await runEtaBacktest(archive.reader, incompleteFolder, incompleteFolder);
  expect(incomplete.njtEstimates.all.allRoutes[5]).toMatchObject({ scored: 0, abstained: { none: 0 } });
  expect(incomplete.passesHistoryOnly).toBe(1);
  const complete = await runEtaBacktest(archive.reader, start, end);
  expect(complete.njtEstimates.atStop.allRoutes[5]).toMatchObject({ scored: 1, medianSeconds: (at - initial) / 1000 - 300,
    schedule: { medianAbsSeconds: 0 } });
  // The next folder prunes this trip date. Even a stale report of a different bus cannot alter the final score.
  const later = new Date(Date.parse(end + 'T00:00:00Z') + 86_400_000 * 3), afterPrune = later.toISOString().slice(0, 10);
  archive.batch(+later, context, [record(+later, 23.1374, undefined, tripId, date, 'synthetic-stale-vehicle')]);
  const longer = await runEtaBacktest(archive.reader, start, afterPrune);
  expect(longer.njtEstimates.all.allRoutes[5]).toEqual(complete.njtEstimates.all.allRoutes[5]);
});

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

it('splits every score set by GPS method and uses the exact 60,000 ms tight cutoff (at-stop passes have no upper bound, so never tight)', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  const at = midnight - 300_000, next = at + 86_400_000;
  archive.batch(at + 30_001, context, [
    record(at - 30_000, 23.1314),
    record(at + 30_000, 23.1354),
    record(at - 30_000, 23.1314, undefined, 'synthetic-second-trip'),
    record(at + 30_001, 23.1354, undefined, 'synthetic-second-trip'),
  ]);
  archive.batch(next, context, [
    record(next - 60_000, 23.1314, undefined, tripId, '20261110'),
    record(next, middleLon, undefined, tripId, '20261110'),
    record(next, middleLon, stopCall, 'synthetic-second-trip', '20261110'),
  ]);
  const report = await runEtaBacktest(archive.reader, from, '2026-11-11');
  expect(report.windows).toMatchObject({ share: 0.75, tightShare: 0.25 });
  for (const { all, bracketed, tight } of Object.values(report.scores)) {
    for (const [block, combined, atStop, betweenFixes] of [[all, 4, 1, 2], [bracketed, 3, 1, 2], [tight, 1, 0, 1]] as const) {
      expect(block.allRoutes.scores[0]?.predicted).toBe(combined);
      expect(block.atStop.allRoutes.scores[0]?.predicted).toBe(atStop);
      expect(block.atStop.byRoute['165T']?.scores[0]?.predicted).toBe(atStop);
      expect(block.betweenFixes.allRoutes.scores[0]?.predicted).toBe(betweenFixes);
    }
    expect(tight.betweenFixes.byRoute['166']?.scores[0]?.predicted).toBe(0);
  }
});

it('counts distinct nonempty bus tags per service-date trip without excluding trips with incidental reports', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  archive.batch(midnight - 60_000, context, [
    record(midnight - 60_000, middleLon, undefined, tripId, serviceDate, ''),
    record(midnight - 60_000, middleLon),
    record(midnight - 60_000, middleLon, undefined, 'synthetic-second-trip', serviceDate, ''),
    ...Array.from({ length: 97 }, (_, index) => record(midnight - 60_000, middleLon, undefined, `test-trip-${index}`)),
  ]);
  archive.batch(midnight, context, [record(midnight, middleLon, undefined, 'synthetic-second-trip')]);
  const later = midnight + 86_400_000;
  archive.batch(later, context, [
    record(later, middleLon, undefined, tripId, serviceDate, 'synthetic-replacement'),
    record(later, middleLon, undefined, tripId, serviceDate, 'synthetic-third-vehicle'),
    record(later, middleLon, undefined, tripId, '20261111', 'synthetic-third-vehicle'),
  ]);
  const one = await runEtaBacktest(archive.reader, from, '2026-11-11');
  expect(one.tripsWithMultipleVehicles).toBe(1);
  expect(one.multiVehicleTrips).toEqual({ trips: 0, ofTrips: 2, share: 0 });
  archive.batch(later + 1000, context, [
    record(later, middleLon, undefined, 'synthetic-second-trip', serviceDate, 'synthetic-replacement'),
  ]);
  const two = await runEtaBacktest(archive.reader, from, '2026-11-11');
  expect(two).toMatchObject({ tripsWithMultipleVehicles: 2, multiVehicleTrips: { trips: 0, ofTrips: 2, share: 0 } });
  expect(two).not.toHaveProperty('claimBlocked');
  expect(JSON.stringify(two)).not.toContain('synthetic-replacement');
});

it('reports explicit arrival differences and scores every target against arrival when the share exceeds one percent', async () => {
  const archive = fakeArchive(), at = midnight - 300_000;
  const context = archive.schedule('synthetic-dwell', undefined, dataset => {
    dataset.trips[0]!.arrivals = [null, dataset.trips[0]!.times[1]! - 90, null];
    dataset.trips[1]!.arrivals = [null, dataset.trips[1]!.times[1]!, null];
  });
  archive.batch(at + 60_000, context, [
    record(at + 60_000, middleLon, stopCall),
    record(at + 60_000, middleLon, stopCall, 'synthetic-second-trip'),
  ]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.arrivalTarget).toEqual({ differing: 1, share: 0.5, medianDiffSeconds: 90 });
  for (const { all, againstArrival } of Object.values(report.scores)) {
    expect(all.allRoutes.scores[0]).toMatchObject({ predicted: 2, mae: 60 });
    expect(againstArrival?.allRoutes.scores[0]).toMatchObject({ predicted: 2, mae: 105 });
    expect(againstArrival?.byRoute['165T']?.scores[0]?.mae).toBe(150);
    expect(againstArrival?.byRoute['166']?.scores[0]?.mae).toBe(60);
  }
});

it('omits the arrival sensitivity scores when exactly one percent of counted arrivals differ', async () => {
  const archive = fakeArchive(), at = midnight - 300_000;
  const ids = Array.from({ length: 99 }, (_, index) => `synthetic-on-time-${index}`);
  const context = archive.schedule('synthetic-one-percent-dwell', undefined, dataset => {
    const trip = dataset.trips[0]!;
    dataset.trips.push(...ids.map(id => ({ ...trip, id })));
    trip.arrivals = [null, trip.times[1]! - 30, null];
  });
  archive.batch(at, context, [record(at, middleLon, stopCall), ...ids.map(id => record(at, middleLon, stopCall, id))]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.arrivalTarget).toEqual({ differing: 1, share: 0.01, medianDiffSeconds: 30 });
  for (const score of Object.values(report.scores)) expect(score).not.toHaveProperty('againstArrival');
});

it('checks the whole service span across schedule versions, including unobserved overnight trips', async () => {
  const archive = fakeArchive(), at = midnight - 900_000, middle = 18 * 3600 + 45 * 60;
  const old = archive.schedule('synthetic-before-rollover', middle), rollover = archive.schedule('synthetic-rollover', middle, dataset => {
    // The second trip has no observations but ends at 01:00 Eastern on the next day.
    dataset.trips[1]!.times[2] = 25 * 3600;
  });
  archive.batch(at, old, [record(at, middleLon, stopCall)]);
  archive.batch(at + 60_000, rollover, [record(at + 60_000, middleLon)]);
  const short = await runEtaBacktest(archive.reader, from, from);
  expect(short).toMatchObject({ eventsCounted: 1, passesHistoryOnly: 1, scoredServiceDates: { first: null, last: null, count: 0 } });
  expect(short.scores.cell.all.allRoutes.scores[1]).toMatchObject({ predicted: 0, abstained: 0 });
  const complete = await runEtaBacktest(archive.reader, from, to);
  expect(complete).toMatchObject({ passesHistoryOnly: 0, scoredServiceDates: { first: from, last: from, count: 1 } });
  expect(complete.scores.hour.all.allRoutes.scores[0]?.predicted).toBe(1);
  // Still seeing a late observation is insufficient when the run missed the start of that service date.
  const late = midnight + 60_000;
  archive.batch(late, rollover, [record(late, middleLon, stopCall)]);
  const missedStart = await runEtaBacktest(archive.reader, to, to);
  expect(missedStart).toMatchObject({ eventsCounted: 1, passesHistoryOnly: 1, scoredServiceDates: { count: 0 } });
});

it('applies the GTFS fall-back time origin and excludes an endpoint exactly at the UTC cutoff', async () => {
  const archive = fakeArchive(), date = '2026-11-01', at = Date.parse(date + 'T23:50:00Z');
  const context = archive.schedule('synthetic-fallback', 18 * 3600 + 50 * 60, dataset => {
    dataset.calendars.weekdays!.added.push('20261101');
  });
  archive.batch(at, context, [record(at, middleLon, stopCall, tripId, '20261101')]);
  const short = await runEtaBacktest(archive.reader, date, date);
  expect(short).toMatchObject({ eventsCounted: 1, passesHistoryOnly: 1, scoredServiceDates: { count: 0 } });
  const complete = await runEtaBacktest(archive.reader, date, '2026-11-02');
  expect(complete).toMatchObject({ passesHistoryOnly: 0, scoredServiceDates: { first: date, last: date, count: 1 } });
  expect(complete.scores.cell.all.allRoutes.scores[0]?.mae).toBe(0);
});

it.each([
  ['3 hours 1 minute', 15 * 3600 + 49 * 60, 1],
  ['exactly 3 hours', 15 * 3600 + 50 * 60, 0],
  ['1 hour', 17 * 3600 + 50 * 60, 0],
])('scores a service date only when the folders read run %s past its last scheduled stop', async (_room, middle, count) => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-late-room', middle);
  // Eastern standard time on Nov 9: the last stop is 10 minutes after the middle one, and the Nov 9 folder ends at midnight UTC.
  const at = Date.parse(from + 'T00:00:00Z') + (middle + 5 * 3600) * 1000;
  archive.batch(at, context, [record(at, middleLon, stopCall)]);
  const short = await runEtaBacktest(archive.reader, from, from);
  expect(short).toMatchObject({ eventsCounted: 1, passesHistoryOnly: 1 - count, scoredServiceDates: { count } });
  const longer = await runEtaBacktest(archive.reader, from, to);
  expect(longer).toMatchObject({ passesHistoryOnly: 0, scoredServiceDates: { first: from, last: from, count: 1 } });
});

it('uses only fully read folders to score service dates after a cap stop', async () => {
  const archive = fakeArchive(), context = archive.schedule('synthetic-midday', 12 * 3600);
  const first = Date.parse(from + 'T17:00:00Z'), second = Date.parse(to + 'T17:00:00Z');
  archive.batch(first, context, [record(first, middleLon, stopCall)]);
  archive.batch(second, context, [record(second, middleLon, stopCall, tripId, '20261110')]);
  archive.batch(second + 60_000, context, [record(second + 60_000, middleLon, stopCall, 'synthetic-second-trip', '20261110')]);
  const report = await runEtaBacktest(archive.reader, from, to, { readCap: 8 });
  expect(report).toMatchObject({ stopped: 'read-cap', lastFullFolder: from, daysRead: 2, eventsCounted: 2,
    passesHistoryOnly: 1, scoredServiceDates: { first: from, last: from, count: 1 } });
  expect(report.scores.cell.all.allRoutes.scores[0]?.predicted).toBe(1);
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
  const report = await runEtaBacktest(archive.reader, from, '2026-11-17');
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

it('skips different objects for the same attempt when split across list pages', async () => {
  const archive = fakeArchive(), context = archive.schedule();
  const first = archive.batch(midnight, context);
  const second = archive.batch(midnight, context, [record(midnight, middleLon, stopCall, 'synthetic-second-trip')]);
  // The newest inserted object is listed first. Each batch key and receipt form a separate page.
  archive.paging.size = 2;
  expect(first.key).not.toBe(second.key);
  const report = await runEtaBacktest(archive.reader, to, to);
  expect(report).toMatchObject({ reads: 2, objectsRead: 0, eventsCounted: 0, objectsSkipped: { 'manifest-mismatch': 1 } });
});

it('skips a batch whose context hash disagrees with its manifest pointer even when both schedules exist', async () => {
  const archive = fakeArchive(), first = archive.schedule(), second = archive.schedule(first.version, 19 * 3600);
  archive.batch(midnight, first);
  const invalid = archive.batch(midnight + 60_000, first, [], encode({
    v: 2, receivedAt: midnight + 60_000, quality: {}, feedVersion: first.version, contextKey: second.contextKey,
    records: [record(midnight + 60_000, middleLon, stopCall, 'synthetic-second-trip')],
  }));
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report).toMatchObject({ objectsRead: 6, eventsCounted: 1, objectsSkipped: { 'unknown-schedule': 1 } });
  expect(archive.calls).toContain(invalid.receipt);
  expect(archive.calls).not.toContain(second.receipt);
});

it('does not count vehicles from a batch skipped for its schedule (Neon 23o)', async () => {
  const archive = fakeArchive(), known = archive.schedule(), missing = archive.schedule('unknown-version');
  archive.missing.add(missing.receipt);
  archive.batch(midnight, known, [record(midnight, middleLon)]);
  archive.batch(midnight + 60_000, missing, [record(midnight + 60_000, middleLon, undefined, tripId, serviceDate, 'synthetic-replacement')]);
  const report = await runEtaBacktest(archive.reader, from, to);
  expect(report.objectsSkipped['unknown-schedule']).toBe(1);
  expect(report.multiVehicleTrips).toMatchObject({ trips: 0, ofTrips: 1 });
});

it('uses each batch’s own verified schedule and counts a missing schedule separately', async () => {
  const archive = fakeArchive();
  const older = archive.schedule('old-version', 18 * 3600 + 56 * 60), newer = archive.schedule('new-version');
  const missing = archive.schedule('unknown-version');
  archive.missing.add(missing.receipt);
  archive.batch(midnight, older);
  archive.batch(midnight + 60_000, newer, [record(midnight + 60_000, middleLon, stopCall, 'synthetic-second-trip')]);
  archive.batch(midnight + 120_000, missing);
  const report = await runEtaBacktest(archive.reader, from, to);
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
  expect(report).toMatchObject({ stopped: 'read-cap', lastFullFolder: null, reads: 6, daysRead: 1, objectsRead: 5, eventsCounted: 1 });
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
const syntheticToken = 'aB0123456789cDef'.repeat(2);
const currentMonth = new Date().toISOString().slice(0, 7);
/** For tests that start several programs in a row: a busy GitHub machine passed Vitest's 5 seconds on Dec 25, 2026. */
const SPAWN_LIMIT = 30_000;
function runCli(base: string, out: string, preload = forbiddenFetch, {
  token = syntheticToken, ledger = join(dirname(out), 'test-ledger.json'), worker = '0',
  readCap, first = to,
}: { token?: string; ledger?: string; worker?: string; readCap?: string; first?: string } = {}) {
  return spawnSync(process.execPath, ['--import', preload, cli, '--from', first, '--to', to, '--out', out,
    '--ledger', ledger, `--worker-class-b=${worker}`, ...(readCap === undefined ? [] : ['--read-cap', readCap])],
  { cwd: repo, env: { ...process.env, ETA_BACKTEST_READER: base, ETA_READER_TOKEN: token }, encoding: 'utf8', timeout: 10_000 });
}

it.each(['http://localhost.example.test:8787', 'http://localhost:8787', 'https://127.0.0.1:8787',
  'http://127.0.0.1', 'http://127.1:8787', 'http://127.0.0.1:0', 'http://127.0.0.1:8787/path',
  'http://127.0.0.1:8787?query', 'http://user@127.0.0.1:8787'])('refuses reader URL %s before trying to fetch', base => {
  const run = runCli(base, join(tmpdir(), 'unused-backtest-output.json'));
  expect(run.status).toBe(1);
  expect(run.stderr.trim()).toBe('Set ETA_BACKTEST_READER to http://127.0.0.1:<port>.');
  expect(run.stdout).toBe('');
});

it.each(['', 'b'.repeat(31), 'G'.repeat(32), syntheticToken + '\n'])('refuses an absent or invalid reader token', token => {
  const run = runCli('http://127.0.0.1:8787', join(tmpdir(), 'unused-backtest-output.json'), forbiddenFetch, { token });
  expect(run.status).toBe(1);
  expect(run.stderr.trim()).toBe('Set ETA_READER_TOKEN to at least 32 hexadecimal characters.');
  expect(run.stdout).toBe('');
});

it('refuses output inside the repository through both direct and symlinked paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-guard-'));
  try {
    const alias = join(dir, 'alias');
    await symlink(repo, alias, 'dir');
    for (const root of [repo, join(repo, 'nonexistent-output-dir'), alias]) {
      const run = runCli('http://127.0.0.1:8787', join(root, 'unused-backtest-output.json'));
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('Choose an --out file outside this git repository.');
      expect(run.stdout).toBe('');
      const ledgerRun = runCli('http://127.0.0.1:8787', join(dir, 'report.json'), forbiddenFetch, { ledger: join(root, 'ledger.json') });
      expect(ledgerRun.status).toBe(1);
      expect(ledgerRun.stderr).toContain('Choose an --ledger file outside this git repository.');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('runs via the installed TypeScript loader and writes a count-only report using stubbed HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-report-'));
  try {
    const key = `v1/${to}/batches/${midnight}-${'a'.repeat(64)}.json.gz`;
    const preload = mockedFetch(`
      if (url.hostname !== '127.0.0.1' || options.redirect !== 'error' || new Headers(options.headers).get('x-reader-token') !== '${syntheticToken}')
        throw new Error('Unexpected reader request');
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
    expect(text + run.stderr + run.stdout).not.toContain(syntheticToken);
    expect(JSON.parse(await readFile(join(dir, 'test-ledger.json'), 'utf8'))).toEqual({ month: currentMonth, reads: 2 });
    expect((await readdir(dir)).sort()).toEqual(['report.json', 'test-ledger.json']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('refuses exhausted budgets and allows the exact headroom limit using the lesser cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-budget-'));
  const base = 'http://127.0.0.1:8787', out = join(dir, 'report.json'), ledger = join(dir, 'test-ledger.json');
  try {
    await writeFile(ledger, JSON.stringify({ month: currentMonth, reads: 500_000 }));
    const exhausted = runCli(base, out);
    expect(exhausted.status).toBe(1);
    expect(exhausted.stderr.trim()).toBe('No reads remain in the backtest cap.');
    await writeFile(ledger, JSON.stringify({ month: currentMonth, reads: 499_998 }));
    const headroom = runCli(base, out, forbiddenFetch, { worker: '4999999' });
    expect(headroom.status).toBe(1);
    expect(headroom.stderr.trim()).toBe('The backtest cap exceeds the remaining monthly Class B headroom.');
    const zero = runCli(base, out, forbiddenFetch, { readCap: '0' });
    expect(zero.status).toBe(1);
    expect(zero.stderr.trim()).toBe('No reads remain in the backtest cap.');
    const invalid = runCli(base, out, forbiddenFetch, { worker: '-1' });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trim()).toBe('Set --worker-class-b to a nonnegative integer.');
    expect(JSON.parse(await readFile(ledger, 'utf8')).reads).toBe(499_998);

    const run = runCli(base, out, mockedFetch(`
      if (url.searchParams.get('prefix') !== 'v1/${from}/batches/') throw new Error('Read cap bypassed');
      return Response.json({ objects: [] });
    `), { worker: '4999999', readCap: '1', first: from });
    expect(run.status).toBe(0);
    expect(JSON.parse(await readFile(out, 'utf8'))).toMatchObject({ reads: 1, stopped: 'read-cap', lastFullFolder: from });
    expect(JSON.parse(await readFile(ledger, 'utf8'))).toEqual({ month: currentMonth, reads: 499_999 });
    const fromLedger = runCli(base, join(dir, 'second-report.json'), mockedFetch('return Response.json({ objects: [] });'),
      { readCap: '5', first: from });
    expect(fromLedger.status).toBe(0);
    expect(JSON.parse(await readFile(ledger, 'utf8'))).toEqual({ month: currentMonth, reads: 500_000 });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, SPAWN_LIMIT);

it('resets the old UTC month and records a failed reader request without leaking its error or replacing a report', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-ledger-'));
  const base = 'http://127.0.0.1:8787', out = join(dir, 'report.json'), ledger = join(dir, 'test-ledger.json');
  try {
    await writeFile(ledger, JSON.stringify({ month: '2000-01', reads: 500_000 }));
    const fail = runCli(base, out, mockedFetch(`
      if (url.searchParams.get('prefix') === 'v1/${from}/batches/') return Response.json({ objects: [] });
      throw new Error('${syntheticToken}');
    `), { first: from });
    expect(fail.status).toBe(1);
    expect(fail.stderr.trim()).toBe('Backtest failed. Check the UTC date range and the local reader responses.');
    expect(fail.stdout).toBe('');
    expect(JSON.parse(await readFile(ledger, 'utf8'))).toEqual({ month: currentMonth, reads: 2 });
    expect(await readdir(dir)).toEqual(['test-ledger.json']);
    await writeFile(out, 'original');
    const overwrite = runCli(base, out);
    expect(overwrite.status).toBe(1);
    expect(overwrite.stderr).toContain('Use a new file in a writable directory.');
    expect(await readFile(out, 'utf8')).toBe('original');
    expect(JSON.parse(await readFile(ledger, 'utf8')).reads).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('renames complete files and keeps the reserved read cap when publishing the final ledger fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eta-cli-rename-'));
  const base = 'http://127.0.0.1:8787', out = join(dir, 'report.json'), ledger = join(dir, 'test-ledger.json');
  const interceptRename = (failLedger: boolean) => `data:text/javascript,${encodeURIComponent(`
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { dirname } from 'node:path';
    const rename = fs.rename;
    fs.rename = async (temp, path) => {
      if (dirname(temp) !== dirname(path) || temp === path) throw new Error('Expected a separate file in the same directory');
      const ready = JSON.parse(await fs.readFile(temp, 'utf8'));
      const reservation = ready.reads === 500000;
      if (path.endsWith('test-ledger.json') && !reservation && ready.reads !== 12 && ready.reads !== 13) throw new Error('Wrong ledger');
      if (path.endsWith('report.json') && ready.reads !== 1) throw new Error('Wrong report');
      await fs.writeFile(path + '.renamed', 'verified');
      if (${failLedger} && path.endsWith('test-ledger.json') && !reservation) throw new Error('Synthetic rename failure');
      await rename(temp, path);
    };
    syncBuiltinESMExports();
    globalThis.fetch = async () => Response.json({ objects: [] });
  `)}`;
  try {
    await writeFile(ledger, JSON.stringify({ month: currentMonth, reads: 11 }));
    const good = runCli(base, out, interceptRename(false));
    expect(good.status).toBe(0);
    await expect(readFile(ledger + '.renamed', 'utf8')).resolves.toBe('verified');
    await expect(readFile(out + '.renamed', 'utf8')).resolves.toBe('verified');
    const next = join(dir, 'next-report.json');
    const failure = runCli(base, next, interceptRename(true));
    expect(failure.status).toBe(1);
    expect(failure.stderr).toContain('Could not save the monthly ledger. It still counts the whole read cap for this run.');
    // The reservation written before the first read stays, so the failed run can never be undercounted.
    expect(JSON.parse(await readFile(ledger, 'utf8')).reads).toBe(500_000);
    expect(await readdir(dir)).not.toContain('test-ledger.json.lock');
    expect(await readdir(dir)).not.toContain('next-report.json');
    const spent = runCli(base, next);
    expect(spent.status).toBe(1);
    expect(spent.stderr).toContain('No reads remain in the backtest cap.');
  } finally { await rm(dir, { recursive: true, force: true }); }
}, SPAWN_LIMIT);
