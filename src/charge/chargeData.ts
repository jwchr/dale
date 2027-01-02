// The Charge tab's two questions: which stations are near one place (Dale's Worker), and how far each is by car (Dale's own road
// map on the phone, then Dale's road service for what that map can't reach). The exact place stays in memory on the phone: what leaves is
// rounded to a block.
import { loadNyRoads } from '../data/nyNow';
import { roadFileUrl } from '../data/carDrives';
import type { RoadAnswer, RoadRequest } from '../data/roadRouting';
import { chargerAnswer, CHARGERS_PATH, type Charger, type ChargerAnswer, type ChargerQuery } from '../domain/chargers';
import { MILE_M, type Spot } from './chargeList';

const ANSWER_WAIT = 15_000, PHONE_MAP_WAIT = 5_000;
/** The latest time a Date can hold; showing a later one would throw. */
const LAST_DATE = 8.64e15;
/** After this the list says which drives are still missing. */
export const DRIVES_WAIT = 15_000;

export async function askChargers(api: string, query: ChargerQuery, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<ChargerAnswer | 'busy' | undefined> {
  try {
    const response = await fetchImpl(new URL(CHARGERS_PATH, api), { method: 'POST', body: JSON.stringify(query), headers: { 'content-type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_WAIT)]), cache: 'no-store', credentials: 'omit', redirect: 'error' });
    if (response.status === 429) return 'busy';
    const answer = response.ok ? chargerAnswer(await response.json()) : undefined;
    return answer && answer.at <= LAST_DATE ? answer : undefined;
  } catch { return undefined; }
}

type RoadWorker = Pick<Worker, 'onmessage' | 'onmessageerror' | 'onerror' | 'postMessage' | 'terminate'>;
type Miles = (number | undefined)[];
/** The way across a mall's parking lot to the nearest road; and an hour and a half, since 25 miles can take that. */
const REACH = { reachM: 600, maxSeconds: 5400 };
/** Dale's wider road map, on a thread of its own. It loads as the tab opens and stays while the tab does, so the second list is measured at once.
 *  A map that failed is asked for again with the next list. */
export function openRoads(makeWorker = (): RoadWorker => new Worker(new URL('../data/roads.worker.ts', import.meta.url), { type: 'module' })) {
  let worker: RoadWorker | undefined, last = 0;
  const waiting = new Map<number, (miles: Miles) => void>();
  const close = () => { worker?.terminate(); worker = undefined; for (const done of waiting.values()) done([]); waiting.clear(); };
  const open = () => {
    if (worker) return worker;
    worker = makeWorker();
    worker.onerror = worker.onmessageerror = close;
    worker.onmessage = ({ data }: MessageEvent<RoadAnswer>) => {
      if (data.type === 'failed') { close(); return; }
      waiting.get(data.id)?.(data.result.state === 'ready' ? data.result.drives.map(drive => drive && drive.metres / MILE_M) : []);
      waiting.delete(data.id);
    };
    worker.postMessage({ type: 'load', url: roadFileUrl(import.meta.env.BASE_URL, location.href, 'roads-wide') } satisfies RoadRequest);
    return worker;
  };
  const start = () => { try { return open(); } catch { close(); return undefined; } };
  start();
  return {
    close,
    /** Miles by car to each stop; an undefined one, or none at all, is what the map can't give in time. */
    miles: (from: Spot, stops: readonly Spot[], signal: AbortSignal) => new Promise<Miles>(resolve => {
      const id = ++last, give = () => finish([]), timer = setTimeout(give, PHONE_MAP_WAIT);
      const finish = (miles: Miles) => { clearTimeout(timer); signal.removeEventListener('abort', give); waiting.delete(id); resolve(miles); };
      signal.addEventListener('abort', give);
      waiting.set(id, finish);
      start()?.postMessage({ type: 'drive', id, from, stops: stops.map(({ lat, lon }) => ({ lat, lon })), opts: REACH } satisfies RoadRequest);
    }),
  };
}
export type Roads = ReturnType<typeof openRoads>;

/** Miles by car by station id. A station missing from the answer has no known drive. `soFar` gets the phone's own when the road service is still to be
 *  asked for the rest, which takes it seconds. `from` is the phone's exact place, for its own map only; the road service is asked from `block`. */
export async function drivesTo(api: string, from: Spot, block: Spot, rows: readonly Charger[], signal: AbortSignal, now: number,
  onPhone: Roads['miles'], soFar: (drives: ReadonlyMap<string, number>) => void = () => {}, onServer = loadNyRoads): Promise<Map<string, number>> {
  const drives = new Map<string, number>(), all = AbortSignal.any([signal, AbortSignal.timeout(DRIVES_WAIT)]);
  try {
    (await onPhone(from, rows, all)).forEach((miles, i) => { if (miles !== undefined) drives.set(rows[i]!.id, miles); });
    // Short ids: the service takes only simple ones, and the station's own never needs to leave.
    const left = rows.filter(row => !drives.has(row.id));
    if (left.length && !all.aborted) {
      soFar(new Map(drives));
      const { answer } = await onServer({ api, origin: block, stops: left.map(({ lat, lon }, i) => ({ id: String(i), lat, lon })), home: false, walk: false, store: undefined, signal: all, now });
      for (const { id, driveMeters } of answer?.stops ?? []) drives.set(left[Number(id)]!.id, driveMeters / MILE_M);
    }
  } catch { /* Out of time, or the tab closed: what is known so far still counts. */ }
  return drives;
}

