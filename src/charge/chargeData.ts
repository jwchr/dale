// The Charge tab's two questions: which stations are near one place (Dale's Worker), and how far each is by car (Dale's own road
// map on the phone, then Dale's road service for what that map can't reach). The place stays in memory and leaves rounded to a block.
import { loadNyRoads } from '../data/nyNow';
import { roadDrives } from '../data/trainsHome';
import { chargerAnswer, CHARGERS_PATH, type Charger, type ChargerAnswer, type ChargerQuery } from '../domain/chargers';
import { MILE_M, type Spot } from './chargeList';

const ANSWER_WAIT = 15_000, PHONE_MAP_WAIT = 5_000;
/** The latest time a Date can hold; showing a later one would throw. */
const LAST_DATE = 8.64e15;
/** After this the list shows, and says which drives are still missing. */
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

const phoneMiles = (from: Spot, stops: readonly Charger[], signal: AbortSignal) => new Promise<(number | undefined)[]>(resolve => {
  let stop = () => {};
  const finish = (found: (number | undefined)[]) => { clearTimeout(timer); signal.removeEventListener('abort', give); stop(); resolve(found); };
  const give = () => finish([]);
  const timer = setTimeout(give, PHONE_MAP_WAIT);
  signal.addEventListener('abort', give);
  stop = roadDrives([{ from, stops }], found => finish(found?.[0]?.map(drive => drive && drive.metres / MILE_M) ?? []));
});

/** The area Dale's road service answers for (worker/road-times.ts); one place outside it would refuse the whole question. */
const served = ({ lat, lon }: Spot) => lat >= 39.5 && lat <= 41.5 && lon >= -75.6 && lon <= -73.3;

/** Miles by car by station id. A station missing from the answer has no known drive. */
export async function drivesTo(api: string, from: Spot, rows: readonly Charger[], signal: AbortSignal, now: number,
  onPhone = phoneMiles, onServer = loadNyRoads): Promise<Map<string, number>> {
  const drives = new Map<string, number>(), all = AbortSignal.any([signal, AbortSignal.timeout(DRIVES_WAIT)]);
  try {
    (await onPhone(from, rows, all)).forEach((miles, i) => { if (miles !== undefined) drives.set(rows[i]!.id, miles); });
    // Short ids: the service takes only simple ones, and the station's own never needs to leave.
    const left = rows.filter(row => !drives.has(row.id) && served(row));
    if (left.length && served(from) && !all.aborted) {
      const { answer } = await onServer({ api, origin: from, stops: left.map(({ lat, lon }, i) => ({ id: String(i), lat, lon })), home: false, store: undefined, signal: all, now });
      for (const { id, driveMeters } of answer?.stops ?? []) drives.set(left[Number(id)]!.id, driveMeters / MILE_M);
    }
  } catch { /* Out of time, or the tab closed: what is known so far still counts. */ }
  return drives;
}

