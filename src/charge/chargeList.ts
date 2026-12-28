// What the Charge tab shows for each station, and in what order. No screen, no network: tests/unit/chargeList.test.ts.
import type { Charger, ChargerOrder } from '../domain/chargers';
import { addDays, localYmd, parseYmd, tzOffsetMinutes, zonedWallTime } from '../domain/time';
import { chargeStrings as s } from './chargeStrings';

export type Spot = { lat: number; lon: number };
/** Where distances start when the phone won't say where it is. */
export const HACKENSACK: Spot = { lat: 40.8871, lon: -74.0411 };
export const MILE_M = 1609.344;
const EASTERN = 'America/New_York', DAY = 86_400_000;
/** A price last checked longer ago than this says its date on the card. */
const OLD = 30 * DAY;

export interface Cost { big: string; unit: string; note: string; more: string; /** To sort by: no price, or closed, goes last. */ rank: number }

const money = (n: number) => `$${n.toFixed(2)}`;
const day = (at: number, year: boolean) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year && { year: 'numeric' }), timeZone: EASTERN });
const yearOf = (at: number) => new Date(at).toLocaleDateString('en-US', { year: 'numeric', timeZone: EASTERN });
/** Every station listed is on Eastern time, wherever the phone is: "HH:MM". */
export function easternClock(now: number) {
  const minutes = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}
/** The next moment it is this time of day ("08:00") in the East: a time the clocks repeat can come twice, and one they skip not at all that day. */
function nextAt(time: string, now: number) {
  const [h, m] = time.split(':').map(Number) as [number, number], today = localYmd(now, EASTERN);
  const moments = [today, addDays(today, 1)].flatMap(ymd => (['first', 'second'] as const).map(which => zonedWallTime(...parseYmd(ymd), h, m, EASTERN, which)));
  return moments.find(at => at > now && easternClock(at) === time) ?? Infinity;
}
/** "16:30" as "4:30 PM", "00:00" as "midnight". */
function hour(time: string) {
  const [h, m] = time.split(':').map(Number) as [number, number];
  if (!m && h % 12 === 0) return h === 12 ? 'noon' : 'midnight';
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h % 24 < 12 ? 'AM' : 'PM'}`;
}

/** What it costs right now, in the few words a card has room for. The rest goes under Details; no fee is ever dropped. */
export function costNow(r: Charger, now: number): Cost {
  const times = r.until !== undefined && now < r.until ? r.times : [], seen = Date.parse(r.seen), old = now - seen > OLD;
  const tags = [...r.tags], more = r.extras.filter(x => !times.length || !x.startsWith('By time of day'));
  let price = r.price, big = price === null ? s.noPrice : money(price), unit = price === null ? '' : s.kwh;
  const clock = easternClock(now), at = times.findIndex(([from, to]) => from <= clock && clock < to);
  if (r.perMin !== null && price === null) { big = money(r.perMin); unit = s.perMinute; }
  if (at >= 0) {
    price = times[at]![2]; big = money(price); unit = s.now;
    // Windows next to each other, and across midnight, can cost the same: the next change is the first one that doesn't.
    const change = [...times.slice(at + 1), ...times.slice(0, at)].find(([, , other]) => other !== price), varies = tags.indexOf(s.varies);
    // A change after the times run out is not known, only that the price varies.
    const says = change && (nextAt(change[0], now) < r.until! ? s.next(money(change[2]), hour(change[0])) : s.varies);
    if (varies >= 0) tags.splice(varies, 1);
    if (says) tags.splice(Math.max(varies, 0), 0, says);
  } else if (price !== null && ((r.low !== null && r.low < price) || r.top || r.times.length > 0)) {
    // Only the range is known, or only the highest price.
    big = r.low !== null && r.low < price ? `${money(r.low)}–${money(price)}` : s.upTo(money(price));
    if (!tags.some(tag => tag.startsWith('Varies'))) tags.unshift(s.varies);
  }
  if (price === 0) { big = s.free; unit = ''; }
  if (old && (unit || price === 0)) tags.push(s.priceFrom(day(seen, yearOf(seen) !== yearOf(now))));
  if (r.company === 'Tesla' && price !== null) more.unshift(s.tesla);
  if (seen && (price !== null || unit || more.length)) more.push(old ? `${s.priceFrom(day(seen, true))}, ${s.mayDiffer}` : s.checked(day(seen, false)));
  return { big, unit, note: tags.join(' · '), more: more.join('. '), rank: r.closed || price === null ? Infinity : price };
}

/** `miles` is always by road, and missing when no drive is known: a straight line never stands in for it. */
export interface Listed { row: Charger; cost: Cost; miles: number | undefined }

/** The stations in order. A longer drive than the limit is left out; one with no known drive goes last, since it may be one. */
export function listed(rows: readonly Charger[], drives: ReadonlyMap<string, number>, { miles: limit, order }: { miles: number; order: ChargerOrder }, now: number): Listed[] {
  return rows.map(row => ({ row, cost: costNow(row, now), miles: drives.get(row.id) })).filter(({ miles }) => miles === undefined || miles <= limit)
    // Two without a price are equal: Infinity minus Infinity is no order at all.
    .sort((a, b) => Number(a.miles === undefined) - Number(b.miles === undefined)
      || (order === 'cheapest' && a.cost.rank !== b.cost.rank ? a.cost.rank - b.cost.rank : 0) || (a.miles ?? 0) - (b.miles ?? 0));
}
