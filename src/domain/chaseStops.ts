import type { CatchStop, catchStops } from './catchStop';
import { byId } from './datasetIndex';
import { canBoardAt, dropIndex } from './place';
import type { RoadPoint } from './roads';
import type { Dataset, Pattern } from './types';

export interface ChaseStop extends CatchStop {
  readonly point?: RoadPoint;
  readonly predictionAt?: number;
}

export const stopPoint = (stop: { lat?: number; lon?: number } | undefined): RoadPoint | undefined => {
  const { lat, lon } = stop ?? {};
  return lat !== undefined && Math.abs(lat) <= 90 && lon !== undefined && Math.abs(lon) <= 180 ? { lat, lon } : undefined;
};

export function chaseStops({ ds, pattern, times, from, skipped, toStopId, predictionFor, elapsed, reporting, now }: {
  ds: Dataset; pattern: Pattern; times: readonly { stopId: string; at: number }[];
  from: number; skipped: ReadonlySet<number>; toStopId?: string;
  predictionFor: (index: number) => { at: number; observedAt: number } | undefined;
  /** NJ Transit's newest time for the bus at this stop has just passed: the bus is due there or gone, so its later timetable time is not
   *  shown as if it were still that far off (a bus running early was given minutes it did not have). */
  elapsed?: (index: number) => boolean;
  reporting: boolean; now: number;
}): { rows: ChaseStop[]; complete: boolean } {
  const { stops } = byId(ds);
  const rows = times.flatMap(({ stopId, at }, index): ChaseStop[] => {
    if (index <= from || skipped.has(index) || !canBoardAt(ds, pattern, index)) return [];
    if (toStopId) {
      let destination = dropIndex(ds, pattern, toStopId, index + 1);
      // A loop can call there twice: go past a skipped call, or one where riders can't get off.
      while (destination > index && (skipped.has(destination) || pattern.noDropOff?.includes(destination))) {
        destination = dropIndex(ds, pattern, toStopId, destination + 1);
      }
      if (destination <= index) return [];
    }
    const prediction = predictionFor(index);
    const bus = prediction ? { at: prediction.at, source: 'live' as const }
      : !elapsed?.(index) && Number.isFinite(at) && at > now ? { at, source: 'schedule' as const } : undefined;
    return [{ index, stopId, point: stopPoint(stops.get(stopId)), bus, predictionAt: prediction?.observedAt }];
  });
  return { rows, complete: reporting && rows.every(row => row.point !== undefined) };
}

type Ready = Extract<ReturnType<typeof catchStops>, { state: 'ready' }>;
export type ChaseRow = Ready['rows'][number];

export function recommendedStops({ best, last, rows }: Ready): ChaseRow[] {
  if (!best) return [];
  const safer = rows.find(row => row.index > best.index && row.verdict === 'catch' && row.stopId !== best.stopId);
  // Prefer the best call when a loop visits the same physical stop twice.
  return [best, last, safer].filter((row, i, picks): row is ChaseRow =>
    !!row && picks.findIndex(other => other?.stopId === row.stopId) === i)
    .sort((a, b) => a.index - b.index);
}

/** The nearest stop before the best one that the bus reaches first, so its absence from the choices is explained. */
export const missedStop = ({ best, rows }: Ready): ChaseRow | undefined =>
  best && rows.filter(row => row.index < best.index && row.verdict === 'late').at(-1);

export function stopDirections(point: RoadPoint, name: string) {
  const coordinates = `${point.lat},${point.lon}`;
  return {
    maps: `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${coordinates}`,
    share: { title: name, url: `https://www.google.com/maps/search/?api=1&query=${coordinates}` },
  };
}
