import { catchStops } from '../domain/catchStop';
import { distanceM } from '../domain/direction';
import { DRIVING_MODEL, ROAD_FORMAT, type RoadPoint } from '../domain/roads';
import type { Fix } from '../domain/tripProgress';
import type { RoadAnswer, RoadRequest } from './roadRouting';

export type DriveAnswer = {
  key: string;
  fix: Fix;
  busAt?: number;
  result: Extract<RoadAnswer, { type: 'drive' }>['result'];
};
export type CarDrivesState = DriveAnswer | 'failed' | undefined;
/** `busAt` is when GPS saw the bus at the last point; that point may move without starting the answers over. */
export type DriveTargets = { key: string; points: readonly (RoadPoint | undefined)[]; busAt?: number };

/** A new bus on the same trip starts the answers over too: the drive to its last position is not the old bus's. */
export const driveTargetsKey = (trip: string, vehicleId: string | undefined, rows: readonly { index: number; stopId: string; point?: RoadPoint }[]) =>
  JSON.stringify([trip, vehicleId ?? null, ...rows.map(({ index, stopId, point }) => [index, stopId, point])]);

export function roadFileUrl(base: string, page: string, file: 'roads' | 'roads-wide' = 'roads'): string {
  return new URL(`data/${file}.dat?v=${DRIVING_MODEL.version}-${ROAD_FORMAT.version}`, new URL(base, page)).href;
}

export function chaseFixProblem(fix: Fix, now: number) {
  if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lon)) return 'invalid';
  const result = catchStops({ now, fix, stops: { rows: [], complete: false }, drives: [] });
  return result.state === 'no_position' ? result.reason : undefined;
}

type RoadWorker = Pick<Worker, 'onmessage' | 'onmessageerror' | 'onerror' | 'postMessage' | 'terminate'>;
type Input = { now: number; fix?: Fix; targets: DriveTargets };
type Request = { id: number; now: number; fix: Fix; key: string; busAt?: number };

export function startCarDrives(url: string, publish: (state: CarDrivesState) => void, makeWorker = (): RoadWorker =>
  new Worker(new URL('./roads.worker.ts', import.meta.url), { type: 'module' })) {
  let worker: RoadWorker | undefined;
  let current: Input | undefined;
  let pending: Request | undefined;
  let requested: Request | undefined;
  let id = 0;

  const stop = () => {
    worker?.terminate();
    worker = undefined;
    current = pending = requested = undefined;
  };
  const fail = () => { stop(); publish('failed'); };
  const post = (message: RoadRequest) => {
    try { worker?.postMessage(message); } catch { fail(); }
  };
  const pump = () => {
    if (!worker || pending || !current?.fix) return;
    const { now, fix, targets } = current;
    if (requested?.key === targets.key
      && now >= requested.now && now - requested.now < 10_000
      && distanceM(fix, requested.fix) < 25) return;
    pending = requested = { id: ++id, now, fix, key: targets.key, busAt: targets.busAt };
    post({ type: 'drive', id, from: { lat: fix.lat, lon: fix.lon }, stops: targets.points });
  };

  try {
    worker = makeWorker();
    worker.onerror = worker.onmessageerror = () => { if (worker) fail(); };
    worker.onmessage = ({ data }: MessageEvent<RoadAnswer>) => {
      if (!worker) return;
      if (data.type === 'failed') { fail(); return; }
      if (!pending || data.id !== pending.id) return;
      const answer = pending;
      pending = undefined;
      if (requested === answer && current?.fix && !chaseFixProblem(answer.fix, current.now)) {
        publish({ key: answer.key, fix: answer.fix, busAt: answer.busAt, result: data.result });
      } else if (requested === answer) {
        requested = undefined;
      }
      pump();
    };
    post({ type: 'load', url });
  } catch {
    fail();
  }

  return {
    stop,
    update(input: Input) {
      if (!worker) return;
      const fix = input.fix && !chaseFixProblem(input.fix, input.now) ? input.fix : undefined;
      if (current && (current.targets.key !== input.targets.key || !fix)) {
        // Finishing this drive can free the worker, but its result no longer belongs on screen.
        requested = undefined;
        publish(undefined);
      }
      current = { ...input, fix };
      pump();
    },
  };
}
