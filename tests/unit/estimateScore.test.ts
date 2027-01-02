import { expect, it } from 'vitest';
import type { ArrivalEvent } from '../../src/domain/arrivalConfidence';
import { EstimateReplay, MULTIPLE_VEHICLES } from '../../src/domain/estimateScore';
import { descriptor, liveDataset, NOW } from '../helpers/liveBus';
import { GPS_BRACKET_MS } from '../../src/domain/gpsArrivals';
import { LIVE_MAX_AGE_MS } from '../../src/domain/liveBus';

it.each([{ cancelled: true }, { skippedStops: [1] }])('withdraws estimates for a later bus on %j without affecting a pass already made', withdrawal => {
  const replay = new EstimateReplay(), serviceDate = descriptor.startDate, template = liveDataset.trips[0]!;
  const id = 'synthetic-withdrawal', tripInstanceId = `${id}@${serviceDate}`;
  const dataset = { ...liveDataset, trips: [{ ...template, id }] };
  const pattern = dataset.patterns.find(p => p.id === template.patternId)!;
  const route = dataset.routes.find(r => r.id === pattern.routeId)!.shortName;
  function update(seconds: number, change: object) {
    const observedAt = NOW + seconds * 1000;
    replay.updates([{ tripInstanceId, observedAt, ...change }], false, dataset, observedAt, serviceDate);
  }
  function pass(index: number, seconds: number, bus: string, cutoff: number) {
    const stopId = pattern.stopIds[index]!, arrivedAt = NOW + seconds * 1000;
    const event: ArrivalEvent = { key: { route, stopId, direction: 0, schedMinute: 448, dayType: 'weekday' },
      serviceDate, arrivedAt, delaySeconds: 0, how: 'between-fixes' };
    replay.pass(event, { tripInstanceId, stopId, stopIndex: index, observedAt: arrivedAt,
      notBefore: NOW + cutoff * 1000, notAfter: arrivedAt + 10_000 }, arrivedAt, serviceDate, bus);
  }
  update(0, { predictionRows: [[1, 300, 0]] });
  pass(1, 300, 'bus1', 270);
  // The later bus has already crossed its cutoff when the withdrawal arrives. A fresh prediction after
  // the withdrawal must not refill its snapshot, but can supply the third bus's later cutoff.
  pass(1, 420, 'bus2', 360);
  update(390, withdrawal);
  update(400, { predictionRows: [[1, 300, 1]] });
  pass(1, 470, 'bus3', 440);
  pass(2, 480, 'bus3', 450);
  pass(2, 490, 'bus2', 460);
  replay.closeDates('99999999', new Map());
  expect(replay.report(new Set([serviceDate]), [route]).all.allRoutes[5]).toMatchObject({
    scored: 0, abstained: { none: 2 }, kinds: { arrival: 0, departure: 0 },
  });
});

it('counts a stop once per bus even if the schedule lists the same stop twice', () => {
  const replay = new EstimateReplay(), serviceDate = descriptor.startDate, route = '165T';
  const tripInstanceId = `synthetic-loop@${serviceDate}`;
  const buses = new Map<string, typeof MULTIPLE_VEHICLES>([[tripInstanceId, MULTIPLE_VEHICLES]]);
  const stops = ['one', 'two', 'three', 'four', 'one', 'five'];
  for (const [tag, count] of [['bus1', 6], ['bus2', 5]] as const) {
    for (let index = 0; index < count; index++) {
      const stopId = stops[index]!, arrivedAt = NOW + (index * 60 + (tag === 'bus1' ? 0 : 10)) * 1000;
      const event: ArrivalEvent = { key: { route, direction: 0, stopId, schedMinute: 448, dayType: 'weekday' },
        serviceDate, arrivedAt, delaySeconds: 0, how: 'at-stop' };
      replay.pass(event, { tripInstanceId, stopId, stopIndex: index, observedAt: arrivedAt }, arrivedAt, serviceDate, tag);
    }
  }
  replay.closeDates('99999999', new Map([[serviceDate, buses]]));
  const report = replay.report(new Set([serviceDate]), [route]);
  expect(report.multiVehicleTripsExcluded).toBe(0);
  expect(report.atStop.allRoutes[5]).toMatchObject({ scored: 0, abstained: { none: 6 } });
});

it('counts the same stops for a bus whether or not the day was saved and picked up again', () => {
  const serviceDate = descriptor.startDate, route = '165T', tripInstanceId = `synthetic-changed-stops@${serviceDate}`;
  // The second bus passes only three stops of the trip. One of them comes up again under another stop's ID.
  const passes: [tag: string, index: number, stopId: string][] = [...[0, 1, 2, 3, 4, 5].map(i => ['bus1', i, `stop-${i}`] as [string, number, string]),
    ['bus2', 0, 'stop-0'], ['bus2', 0, 'other-0'], ['bus2', 0, 'other-1'], ['bus2', 1, 'stop-1'], ['bus2', 2, 'stop-2']];
  const counts = (saveAfter: number) => {
    let replay = new EstimateReplay();
    passes.forEach(([tag, stopIndex, stopId], i) => {
      const arrivedAt = NOW + i * 60_000;
      replay.pass({ key: { route, direction: 0, stopId, schedMinute: 448, dayType: 'weekday' }, serviceDate, arrivedAt, delaySeconds: 0, how: 'at-stop' },
        { tripInstanceId, stopId, stopIndex, observedAt: arrivedAt }, arrivedAt, serviceDate, tag);
      if (i === saveAfter) replay = EstimateReplay.restore(JSON.parse(JSON.stringify(replay.save(serviceDate))));
    });
    replay.closeDates('99999999', new Map());
    return replay.dayCounts(serviceDate);
  };
  expect(counts(-1)).toMatchObject({ trips: 0, ofTrips: 1 });
  for (let i = 0; i < passes.length; i++) expect(counts(i)).toEqual(counts(-1));
});

it('scores a kept estimate and accounts for withdrawals, malformed rows and extra bus reports', () => {
  const replay = new EstimateReplay();
  const coveredDate = descriptor.startDate;
  const uncoveredDate = '20261105';
  const tripIds = ['synthetic-kept', 'synthetic-skipped', 'synthetic-cancelled', 'synthetic-two-buses'] as const;
  const [kept, skipped, cancelled, twoBuses] = tripIds;
  const template = liveDataset.trips[0]!;
  const dataset = { ...liveDataset, trips: tripIds.map(id => ({ ...template, id })) };
  const pattern = dataset.patterns.find(p => p.id === template.patternId)!;
  const route = dataset.routes.find(r => r.id === pattern.routeId)!.shortName;
  const stopIndex = 1, stopId = pattern.stopIds[stopIndex]!;
  const tripInstance = (tripId: string, date: string) => `${tripId}@${date}`;

  function addPasses(serviceDate: string, observedAt: number, trips: readonly string[]) {
    const arrivedAt = observedAt + 660_000;
    const event: ArrivalEvent = {
      key: { route, direction: 0, stopId, schedMinute: 448, dayType: 'weekday' },
      serviceDate, arrivedAt, delaySeconds: 180, how: 'between-fixes',
    };
    replay.updates(trips.map(tripId => ({
      tripInstanceId: tripInstance(tripId, serviceDate), observedAt,
      predictionRows: [[stopIndex, 600, 0]],
    })), false, dataset, observedAt, serviceDate);
    for (const tripId of trips) {
      replay.pass(event, {
        tripInstanceId: tripInstance(tripId, serviceDate), stopId, stopIndex,
        observedAt: arrivedAt, notBefore: arrivedAt - 20_000, notAfter: arrivedAt + 25_000,
      }, arrivedAt - 180_000, serviceDate);
    }
  }

  addPasses(coveredDate, NOW, tripIds);
  addPasses(uncoveredDate, NOW + 86_400_000, [kept]);
  const withdrawalAt = NOW + 650_000;
  replay.updates([
    { tripInstanceId: tripInstance(skipped, coveredDate), observedAt: withdrawalAt, skippedStops: [stopIndex] },
    { tripInstanceId: tripInstance(cancelled, coveredDate), observedAt: withdrawalAt, cancelled: true },
    { tripInstanceId: tripInstance(kept, coveredDate), observedAt: withdrawalAt, predictionRows: [[stopIndex, 600, 2]] },
  ], false, dataset, withdrawalAt, coveredDate);
  replay.closeDates('20261106', new Map([
    [coveredDate, new Map([[tripInstance(twoBuses, coveredDate), MULTIPLE_VEHICLES]])],
  ]));

  const { malformedRows, omittedBatches, multiVehicleTripsExcluded, tripsWithMultipleVehicles, betweenFixes, all, atStop, stopCall } =
    replay.report(new Set([coveredDate]), [route]);
  expect({ malformedRows, omittedBatches, multiVehicleTripsExcluded, tripsWithMultipleVehicles }).toEqual({
    malformedRows: 1, omittedBatches: 0, multiVehicleTripsExcluded: 0, tripsWithMultipleVehicles: 1,
  });
  expect(betweenFixes.allRoutes[10]).toEqual({
    scored: 2, abstained: { 'passed-first': 0, 'skipped-over': 0, none: 2 },
    kinds: { arrival: 2, departure: 0 },
    medianSeconds: 60, medianAbsSeconds: 60, medianAbsBest: 40, medianAbsWorst: 85, p90AbsSeconds: 60,
    within1Min: 1, within3Min: 1, earlyOver1Min: 0,
    schedule: { medianAbsSeconds: 180, clearlyBetter: 'njt' },
  });
  expect(betweenFixes.byRoute[route]![10]).toEqual(betweenFixes.allRoutes[10]);
  expect(all).toEqual(betweenFixes);
  expect(atStop.allRoutes[10]!.scored).toBe(0);
  expect(stopCall.allRoutes[10]!.scored).toBe(0);
  const bothDates = replay.report(new Set([coveredDate, uncoveredDate]), [route]);
  expect(bothDates.betweenFixes.allRoutes[10]!.scored).toBe(3);
});

it('holds estimates long enough for a pass taken back by the age of its place, so one made after the cutoff is never scored (CodeRabbit, #755)', () => {
  const run = (advanceBetween: boolean) => {
    const replay = new EstimateReplay(), serviceDate = descriptor.startDate, template = liveDataset.trips[0]!;
    const id = 'synthetic-hold', tripInstanceId = `${id}@${serviceDate}`, dataset = { ...liveDataset, trips: [{ ...template, id }] };
    const pattern = dataset.patterns.find(p => p.id === template.patternId)!, route = dataset.routes.find(r => r.id === pattern.routeId)!.shortName;
    // The poll at `attempt` can still reveal a pass whose cutoff lies up to 20 seconds before the old hold. Here it is 10 seconds
    // before it, and NJ Transit made an estimate 5 seconds after that cutoff: too late to count for this pass.
    const attempt = NOW + 600_000, cutoff = attempt - LIVE_MAX_AGE_MS - GPS_BRACKET_MS - 10_000, made = cutoff + 5_000, arrivedAt = cutoff + 15_000;
    replay.updates([{ tripInstanceId, observedAt: made, predictionRows: [[1, 300, 0]] }], false, dataset, made, serviceDate);
    if (advanceBetween) replay.advance(attempt, {});
    const stopId = pattern.stopIds[1]!;
    replay.pass({ key: { route, stopId, direction: 0, schedMinute: 448, dayType: 'weekday' }, serviceDate, arrivedAt, delaySeconds: 0, how: 'between-fixes' },
      { tripInstanceId, stopId, stopIndex: 1, observedAt: arrivedAt, notBefore: cutoff, notAfter: arrivedAt + 10_000 }, arrivedAt, serviceDate, 'bus1');
    replay.closeDates('99999999', new Map());
    return replay.report(new Set([serviceDate]), [route]).all.allRoutes[5];
  };
  expect(run(false)).toMatchObject({ scored: 0, abstained: { none: 1 } });
  expect(run(true)).toEqual(run(false));
});
