import { expect, it } from 'vitest';
import type { ArrivalEvent } from '../../src/domain/arrivalConfidence';
import { EstimateReplay, MULTIPLE_VEHICLES } from '../../src/domain/estimateScore';
import { descriptor, liveDataset, NOW } from '../helpers/liveBus';

it('scores a kept estimate and accounts for withdrawals, malformed rows and excluded trips', () => {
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

  const { malformedRows, omittedBatches, multiVehicleTripsExcluded, betweenFixes, all, atStop, stopCall } =
    replay.report(new Set([coveredDate]), [route]);
  expect({ malformedRows, omittedBatches, multiVehicleTripsExcluded }).toEqual({
    malformedRows: 1, omittedBatches: 0, multiVehicleTripsExcluded: 1,
  });
  expect(betweenFixes.allRoutes[10]).toEqual({
    scored: 1, abstained: { 'passed-first': 0, 'skipped-over': 0, none: 2 },
    kinds: { arrival: 1, departure: 0 },
    medianSeconds: 60, medianAbsSeconds: 60, medianAbsBest: 40, medianAbsWorst: 85, p90AbsSeconds: 60,
    within1Min: 1, within3Min: 1, earlyOver1Min: 0,
    schedule: { medianAbsSeconds: 180, clearlyBetter: 'njt' },
  });
  expect(betweenFixes.byRoute[route]![10]).toEqual(betweenFixes.allRoutes[10]);
  expect(all).toEqual(betweenFixes);
  expect(atStop.allRoutes[10]!.scored).toBe(0);
  expect(stopCall.allRoutes[10]!.scored).toBe(0);
  const bothDates = replay.report(new Set([coveredDate, uncoveredDate]), [route]);
  expect(bothDates.betweenFixes.allRoutes[10]!.scored).toBe(2);
});
