import {
  isPathStation, LIVE_PATH_MAX_BYTES, LIVE_PATH_MAX_ROWS, LIVE_PATH_SOURCE, validPathReceipt, validPathTime,
  type LivePathReading, type PathArrival,
} from '../src/domain/livePath';
import { validServiceDate } from '../src/domain/time';

const headSigns = new Map<string, [PathArrival['target'], boolean]>([
  ['Hoboken', ['HOB', false]], ['Journal Square', ['JSQ', false]], ['Journal Square via Hoboken', ['JSQ', true]],
  ['33rd Street', ['33S', false]], ['33rd Street via Hoboken', ['33S', true]],
  ['World Trade Center', ['WTC', false]], ['Newark', ['NWK', false]],
]);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function timestamp(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{1,9})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match || !validServiceDate(match[1]! + match[2]! + match[3]!)) return NaN;
  // Use each row's explicit UTC offset, and keep the fractional seconds rather than asking Date to round them.
  return Date.parse(value.slice(0, 19) + match[8]) / 1000 + Number(match[7] ?? 0);
}

export function readPathArrivals(value: unknown, receivedAt: number): LivePathReading | undefined {
  const results = object(value)?.results;
  if (!Array.isArray(results) || !validPathReceipt(receivedAt)) return;
  const trains: PathArrival[] = [];
  let found = false, omitted = 0;
  for (const result of results) {
    const stationRow = object(result);
    if (typeof stationRow?.consideredStation !== 'string') return;
    const { consideredStation: station, destinations } = stationRow;
    if (!isPathStation(station)) continue;
    if (!Array.isArray(destinations)) return;
    found = true;
    for (const item of destinations) {
      const group = object(item);
      if (typeof group?.label !== 'string' || !Array.isArray(group.messages)) return;
      const direction = group.label === 'ToNJ' ? 'NJ' : group.label === 'ToNY' ? 'NY' : undefined;
      for (const item of group.messages) {
        const message = object(item);
        const headSign = message?.headSign;
        const destination = typeof headSign === 'string' ? headSigns.get(headSign) : undefined;
        const at = timestamp(message?.lastUpdated);
        const seconds = message?.secondsToArrival;
        const expectedAt = at + (typeof seconds === 'string' && /^\d{1,10}$/.test(seconds) ? Number(seconds) : NaN);
        if (!direction || !destination || destination[0] !== message?.target || !validPathTime(at, expectedAt, receivedAt)
          || trains.length === LIVE_PATH_MAX_ROWS) {
          omitted++;
          continue;
        }
        const [target, viaHoboken] = destination;
        trains.push({ station, direction, target, viaHoboken, expectedAt, at });
      }
    }
  }
  // Rows PATH sent but none usable is a stopped or changed feed, not an empty platform.
  if (!found || (omitted > 0 && trains.length === 0)) return;
  const packet = (): LivePathReading =>
    ({ v: 1, source: LIVE_PATH_SOURCE, receivedAt, state: 'live', trains, ...(omitted > 0 && { omitted }) });
  while (JSON.stringify(packet()).length > LIVE_PATH_MAX_BYTES) {
    trains.pop();
    omitted++;
  }
  return packet();
}
