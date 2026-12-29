// What the Charge tab shows for each station, and in what order. No screen, no network: tests/unit/chargeList.test.ts.
import type { Charger, ChargerOrder } from '../domain/chargers';
import { clockChangeBetween, tzOffsetMinutes } from '../domain/time';
import { chargeStrings as s } from './chargeStrings';
import type { YourPrice, YourPrices } from './yourPrices';

export type Spot = { lat: number; lon: number };
/** Where distances start when the phone won't say where it is. */
export const HACKENSACK: Spot = { lat: 40.8871, lon: -74.0411 };
export const MILE_M = 1609.344;
const EASTERN = 'America/New_York', DAY = 86_400_000;
/** A price last checked longer ago than this is marked as old on the card, in months. */
const OLD = 30 * DAY, MONTH = 30.44 * DAY;

export interface Cost { big: string; unit: string; /** "Price is 7 months old", or '' for a recent one. */ old: string; note: string; /** The change it announces in `note`, like "$0.60 from 8 AM", or ''. */ next: string; more: string; /** To sort by, fees counted: no price, or closed, goes last. */ rank: number }

const money = (n: number) => `$${n.toFixed(2)}`;
const day = (at: number, year: boolean) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year && { year: 'numeric' }), timeZone: EASTERN });
/** Every station listed is on Eastern time, wherever the phone is: "HH:MM". */
export function easternClock(now: number) {
  const minutes = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
}
/** The next moment it is this time of day ("08:00") in the East. Never said when the clocks change in the next 24 hours: hours repeat or go missing, so the card says only that the price varies. */
function nextAt(time: string, now: number) {
  if (clockChangeBetween(now, now + DAY, EASTERN)) return Infinity;
  const [to, from] = [time, easternClock(now)].map(at => { const [h, m] = at.split(':').map(Number) as [number, number]; return h * 60 + m; }) as [number, number];
  return (Math.floor(now / 60_000) + (to - from + 1440) % 1440) * 60_000;
}
/** "16:30" as "4:30 PM", "00:00" as "midnight". */
function hour(time: string) {
  const [h, m] = time.split(':').map(Number) as [number, number];
  if (!m && h % 12 === 0) return h === 12 ? 'noon' : 'midnight';
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h % 24 < 12 ? 'AM' : 'PM'}`;
}

/** A usual stop, so places with different fees sort by what they come to: 40 kWh in half an hour, or longer where the charger can't go that fast. */
const STOP = 40;
const stopMinutes = ({ kw }: Charger) => Math.max(30, Math.ceil(STOP / (kw ?? Infinity) * 60));
const allIn = (r: Charger, price: number, session: number, min: number) => price + (session + min * stopMinutes(r)) / STOP;
const SESSION = /^\$([\d.]+) (?:session|connection) fee$/;
const sessionFee = (r: Charger) => Number(r.tags.map(tag => SESSION.exec(tag)?.[1]).find(Boolean) ?? 0);

/** What it costs right now, in the few words a card has room for. The rest goes under Details; no fee is ever dropped. */
export function costNow(r: Charger, now: number): Cost {
  const times = r.until !== undefined && now < r.until ? r.times : [], seen = Date.parse(r.seen), old = now - seen > OLD;
  let next = '';
  const tags = [...r.tags], more = r.extras.filter(x => !times.length || !x.startsWith('By time of day'));
  let price = r.price, big = price === null ? s.noPrice : money(price), unit = price === null ? '' : s.kwh;
  const clock = easternClock(now), at = times.findIndex(([from, to]) => from <= clock && clock < to);
  if (r.perMin !== null && price === null) { big = money(r.perMin); unit = s.perMinute; }
  if (at >= 0) {
    price = times[at]![2]; big = money(price); unit = s.now;
    // Windows next to each other, and across midnight, can cost the same: the next change is the first one that doesn't.
    const change = [...times.slice(at + 1), ...times.slice(0, at)].find(([, , other]) => other !== price), varies = tags.indexOf(s.varies);
    // A change after the times run out is not known, only that the price varies.
    if (change && nextAt(change[0], now) < r.until!) next = s.next(money(change[2]), hour(change[0]));
    const says = change && (next || s.varies);
    if (varies >= 0) tags.splice(varies, 1);
    if (says) tags.splice(Math.max(varies, 0), 0, says);
  } else if (price !== null && ((r.low !== null && r.low < price) || r.top || r.times.length > 0)) {
    // Only the range is known, or only the highest price.
    big = r.low !== null && r.low < price ? `${money(r.low)}–${money(price)}` : s.upTo(money(price));
    if (!tags.some(tag => tag.startsWith('Varies'))) tags.unshift(s.varies);
  }
  if (price === 0) { big = s.free; unit = ''; }
  if (r.company === 'Tesla' && price !== null) more.unshift(s.tesla);
  if (seen && (price !== null || unit || more.length)) more.push(old ? `${s.priceFrom(day(seen, true))}, ${s.mayDiffer}` : s.checked(day(seen, false)));
  return { big, unit, old: old && (unit || price === 0) ? s.old(Math.max(1, Math.floor((now - seen) / MONTH))) : '', note: tags.join(' · '), next, more: more.join('. '), rank: r.closed || (price === null && r.perMin === null) ? Infinity : allIn(r, price ?? 0, sessionFee(r), r.perMin ?? 0) };
}

/** The price the rider saw goes first, and the list's moves under Details with every fee. Once theirs is over 30 days old, a newer one from the list takes its place back. */
export function withYours(cost: Cost, yours: YourPrice, row: Charger, now: number): Cost {
  // A fee left empty is the list's. At a place the list prices only by the minute, that is its price and no fee, and theirs per kWh replaces it.
  const { price, per, at } = yours, min = per === 'min' ? price : yours.min ?? (row.price === null ? undefined : row.perMin ?? undefined), session = yours.session ?? sessionFee(row);
  const age = now - at, free = price === 0 && !session && !min, big = free ? s.free : money(price), unit = free ? '' : per === 'min' ? s.perMinute : s.kwh;
  const all = (...parts: (string | false | undefined)[]) => parts.filter(Boolean);
  const fees = (min: number | undefined) => all(!!yours.session && s.session(money(yours.session)), per === 'kWh' && !!min && money(min) + s.perMinute);
  const priced = !!cost.unit || cost.big === s.free; // a list with no price has nothing to put in its place
  if (priced && age > OLD && Date.parse(row.seen) > at) return { ...cost, more: all(cost.more, s.sawOn([free ? 'it free' : big + unit, ...fees(yours.min)].join(', '), day(at, true))).join('. ') };
  const listSays = priced && s.listSays(cost.big[0]!.toLowerCase() + cost.big.slice(1) + cost.unit + (cost.next && `, ${cost.next}`));
  const rank = allIn(row, per === 'min' ? 0 : price, session, min ?? 0);
  // A fee they typed stands in for the list's word on it. The list's next price says nothing about theirs, only that the price moves.
  const tags = (cost.next ? cost.note.replace(cost.next, s.varies) : cost.note).split(' · ').filter(tag => !(yours.session !== undefined && SESSION.test(tag)) && !(min !== undefined && tag === s.timeFees));
  return { big, unit, old: age > OLD ? s.old(Math.max(1, Math.floor(age / MONTH))) : '', next: '',
    note: all(s.youSaw(day(at, age > OLD)), ...fees(min), ...tags).join(' · '),
    more: all((!!session || !!min) && s.comesTo(money(rank), STOP, stopMinutes(row)), listSays, cost.more).join('. '), rank: row.closed ? Infinity : rank };
}

/** `miles` is always by road, and missing when no drive is known: a straight line never stands in for it. */
export interface Listed { row: Charger; cost: Cost; miles: number | undefined }

/** The stations in order. A longer drive than the limit is left out; one with no known drive goes last, since it may be one. */
export function listed(rows: readonly Charger[], drives: ReadonlyMap<string, number>, { miles: limit, order }: { miles: number; order: ChargerOrder }, now: number,
  yours: YourPrices = {}, /** The prices the order goes by, so a card stays put under the thumb that just saved one. */ placed = yours): Listed[] {
  const costs = (row: Charger, mine: YourPrices) => { const cost = costNow(row, now), own = mine[row.id]; return own ? withYours(cost, own, row, now) : cost; };
  return rows.map(row => ({ row, cost: costs(row, yours), rank: costs(row, placed).rank, miles: drives.get(row.id) })).filter(({ miles }) => miles === undefined || miles <= limit)
    // Two without a price are equal: Infinity minus Infinity is no order at all.
    .sort((a, b) => Number(a.miles === undefined) - Number(b.miles === undefined)
      || (order === 'cheapest' && a.rank !== b.rank ? a.rank - b.rank : 0) || (a.miles ?? 0) - (b.miles ?? 0))
    .map(({ row, cost, miles }) => ({ row, cost, miles }));
}
