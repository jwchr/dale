import { roadFileUrl } from './carDrives';
import type { RoadAnswer, RoadRequest } from './roadRouting';
import type { Drive, RoadPoint } from '../domain/roads';
import { parseRailSchedule, type RailSchedule } from '../domain/railSchedule';

let timetable: Promise<RailSchedule | undefined> | undefined;

/** One request per page, only when a screen needs trains; a failed load is tried again next time. */
export function loadRailSchedule() {
  return timetable ??= fetch(`${import.meta.env.BASE_URL}data/rail.json`)
    .then(async response => response.ok ? parseRailSchedule(await response.json()) : undefined)
    .catch(() => undefined)
    .then(schedule => { if (!schedule) timetable = undefined; return schedule; });
}

type RoadWorker = Pick<Worker, 'onmessage' | 'onmessageerror' | 'onerror' | 'postMessage' | 'terminate'>;
export type DriveSearch = { from: RoadPoint; stops: readonly RoadPoint[] };

/**
 * Drives worked out on the phone from Dale's own road map, off the screen's thread; no position leaves the phone.
 * One answer, a list of drives per search, with the road map's own date; an undefined drive is one the map cannot give. Undefined when the map failed.
 */
export function roadDrives(searches: readonly DriveSearch[], done: (drives: (readonly (Drive | undefined)[])[] | undefined, mapDate?: string) => void,
  makeWorker = (): RoadWorker => new Worker(new URL('./roads.worker.ts', import.meta.url), { type: 'module' })): () => void {
  let worker: RoadWorker | undefined, mapDate: string | undefined;
  const stop = () => { worker?.terminate(); worker = undefined; };
  const finish = (drives?: (readonly (Drive | undefined)[])[]) => { if (worker) { stop(); done(drives, mapDate); } };
  try {
    worker = makeWorker();
    const answers = new Map<number, readonly (Drive | undefined)[]>();
    worker.onerror = worker.onmessageerror = () => finish();
    worker.onmessage = ({ data }: MessageEvent<RoadAnswer>) => {
      if (data.type === 'failed') return finish();
      if (data.result.state === 'ready') mapDate = data.result.mapDate;
      answers.set(data.id, data.result.state === 'ready' ? data.result.drives : searches[data.id]!.stops.map(() => undefined));
      if (answers.size === searches.length) finish(searches.map((_, id) => answers.get(id)!));
    };
    const post = (message: RoadRequest) => worker!.postMessage(message);
    post({ type: 'load', url: roadFileUrl(import.meta.env.BASE_URL, location.href) });
    searches.forEach(({ from, stops }, id) => post({ type: 'drive', id, from, stops }));
  } catch {
    stop();
    done(undefined);
  }
  return stop;
}
