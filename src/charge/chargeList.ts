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

export interface Cost { big: string; unit: string; /** "Price is 7 months old", or '' for a recent one. */ old: string; note: string; more: string; /** To sort by, fees counted: no price, or closed, goes last. */ rank: number }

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
const SESSION = /^\$([\d.]+) (?:session|connection) fee$/, PLUS_SESSION = /^Plus \$[\d.]+ (?:session|connection) fee$/;
const sessionTag = (r: Charger) => r.tags.find(tag => SESSION.test(tag));
const sessionFee = (r: Charger) => Number(SESSION.exec(sessionTag(r) ?? '')?.[1] ?? 0);

/** Writes a price with whatever writes its numbers: alone, or with the fees counted. */
type Shape = (write: (n: number) => string) => string;
const lower = (text: string) => text.slice(0, 1).toLowerCase() + text.slice(1);
const all = (...parts: (string | false | undefined)[]) => parts.filter(Boolean) as string[];
/** With fees of a known amount, the big number is what a usual stop comes to, marked ~. What it is made of goes in the note. */
function withFees(r: Charger, shape: Shape, session: number, min: number, fee: string | undefined) {
  if (!session && !min) return undefined;
  return {
    big: shape(n => `~${money(allIn(r, n, session, min))}`).replace('–~', '–'),
    parts: s.withFees(all(lower(shape(money)) + s.kwh, !!session && fee, !!min && money(min) + s.perMinute).join(' + ')),
    spread: s.spread(STOP, min ? stopMinutes(r) : 0),
  };
}

/** What the list says about a place, without its fees counted in: for under Details, once the rider's own price is the big one. */
interface ListSays { said: string; tags: string[]; notes: string[] }

/** What it costs right now, in the few words a card has room for. The rest goes under Details; no fee is ever dropped. */
export function costNow(r: Charger, now: number, yours?: YourPrice): Cost {
  const times = r.until !== undefined && now < r.until ? r.times : [], seen = Date.parse(r.seen), old = now - seen > OLD;
  const tags = [...r.tags], notes = r.extras.filter(x => !times.length || !x.startsWith('By time of day')), session = sessionFee(r), min = r.perMin ?? 0;
  let price = r.price, unit = s.kwh, next: Shape | undefined, shape: Shape = write => write(price ?? 0);
  const clock = easternClock(now), at = times.findIndex(([from, to]) => from <= clock && clock < to);
  if (at >= 0) {
    price = times[at]![2]; unit = s.now;
    // Windows next to each other, and across midnight, can cost the same: the next change is the first one that doesn't.
    const change = [...times.slice(at + 1), ...times.slice(0, at)].find(([, , other]) => other !== price), varies = tags.indexOf(s.varies);
    if (varies >= 0) tags.splice(varies, 1);
    if (change) tags.splice(Math.max(varies, 0), 0, s.varies);
    // A change after the times run out is not known, only that the price varies.
    if (change && nextAt(change[0], now) < r.until!) next = write => s.next(write(change[2]), hour(change[0]));
  } else if (price !== null && ((r.low !== null && r.low < price) || r.top || r.times.length > 0)) {
    // Only the range is known, or only the highest price.
    const { low } = r, top = price;
    shape = low !== null && low < top ? write => `${write(low)}–${write(top)}` : write => s.upTo(write(top));
    if (!tags.some(tag => tag.startsWith('Varies'))) tags.unshift(s.varies);
  }
  const fees = price === null ? undefined : withFees(r, shape, session, min, sessionTag(r)), byMinute = price === null && r.perMin !== null;
  const said = byMinute ? money(min) + s.perMinute : price === null ? '' : price === 0 ? lower(s.free) : lower(shape(money)) + unit;
  if (r.company === 'Tesla' && price !== null) notes.unshift(s.tesla);
  if (seen && (said || notes.length)) notes.push(old ? `${s.priceFrom(day(seen, true))}, ${s.mayDiffer}` : s.checked(day(seen, false)));
  const rank = price === null && !byMinute ? Infinity : allIn(r, price ?? 0, session, min);
  const shown = tags.filter(tag => !(fees && SESSION.test(tag))).map(tag => tag === s.varies && next ? next(n => fees ? `~${money(allIn(r, n, session, min))}` : money(n)) : tag);
  const cost: Cost = {
    big: fees ? fees.big : byMinute ? money(min) : price === null ? s.noPrice : price === 0 ? s.free : shape(money),
    unit: byMinute ? s.perMinute : price === null || (price === 0 && !fees) ? '' : unit,
    old: old && said ? s.old(Math.max(1, Math.floor((now - seen) / MONTH))) : '', note: all(fees?.parts, ...shown).join(' · '),
    more: all(fees ? fees.spread : byMinute && s.comesTo(money(rank), STOP, stopMinutes(r)), ...notes.filter(x => !(fees && PLUS_SESSION.test(x)))).join('. '),
    rank: r.closed ? Infinity : rank,
  };
  return yours ? withYours(r, yours, cost, { said: said && said + (next ? `, ${next(money)}` : ''), tags, notes }, now) : cost;
}

/** The price the rider saw goes first, and the list's moves under Details with every fee. Once theirs is over 30 days old, a newer one from the list takes its place back. */
function withYours(row: Charger, yours: YourPrice, cost: Cost, list: ListSays, now: number): Cost {
  // A fee left empty is the list's. At a place the list prices only by the minute, that is its price and no fee, and theirs per kWh replaces it.
  const { price, per, at } = yours, perMin = per === 'min', min = perMin ? price : yours.min ?? (row.price === null ? undefined : row.perMin ?? undefined), session = yours.session ?? sessionFee(row);
  const age = now - at, unit = perMin ? s.perMinute : s.kwh, fee = yours.session === undefined ? sessionTag(row) : s.session(money(session));
  // Newer in the list, unless it has no price to put in its place.
  if (list.said && age > OLD && Date.parse(row.seen) > at) {
    const typed = all(!price && !yours.session && !yours.min ? 'it free' : money(price) + unit, !!yours.session && s.session(money(yours.session)), !!yours.min && money(yours.min) + s.perMinute);
    return { ...cost, more: all(cost.more, s.sawOn(typed.join(', '), day(at, true))).join('. ') };
  }
  const fees = perMin ? undefined : withFees(row, write => write(price), session, min ?? 0, fee), free = !fees && !price && !session, rank = allIn(row, perMin ? 0 : price, session, min ?? 0);
  return {
    big: fees ? fees.big : free ? s.free : money(price), unit: free ? '' : unit, old: age > OLD ? s.old(Math.max(1, Math.floor(age / MONTH))) : '',
    note: all(s.youSaw(day(at, age > OLD)), fees ? fees.parts : session > 0 && fee, ...list.tags.filter(tag => !SESSION.test(tag) && !(min !== undefined && tag === s.timeFees))).join(' · '),
    more: all(fees ? fees.spread : perMin && !free && s.comesTo(money(rank), STOP, stopMinutes(row)), list.said && s.listSays(list.said), ...list.notes).join('. '),
    rank: row.closed ? Infinity : rank,
  };
}

/** `miles` is always by road, and missing when no drive is known: a straight line never stands in for it. */
export interface Listed { row: Charger; cost: Cost; miles: number | undefined }

/** The stations in order. A longer drive than the limit is left out; one with no known drive goes last, since it may be one. */
export function listed(rows: readonly Charger[], drives: ReadonlyMap<string, number>, { miles: limit, order }: { miles: number; order: ChargerOrder }, now: number,
  yours: YourPrices = {}, /** The prices the order goes by, so a card stays put under the thumb that just saved one. */ placed = yours): Listed[] {
  const costs = (row: Charger, mine: YourPrices) => costNow(row, now, mine[row.id]);
  return rows.map(row => ({ row, cost: costs(row, yours), rank: costs(row, placed).rank, miles: drives.get(row.id) })).filter(({ miles }) => miles === undefined || miles <= limit)
    // Two without a price are equal: Infinity minus Infinity is no order at all.
    .sort((a, b) => Number(a.miles === undefined) - Number(b.miles === undefined)
      || (order === 'cheapest' && a.rank !== b.rank ? a.rank - b.rank : 0) || (a.miles ?? 0) - (b.miles ?? 0))
    .map(({ row, cost, miles }) => ({ row, cost, miles }));
}
