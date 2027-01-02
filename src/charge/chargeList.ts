// What the Charge tab shows for each station, and in what order. No screen, no network: tests/unit/chargeList.test.ts.
import { inHours, type Charge, type Charger, type ChargerOrder, type Hours, type SeenPrice, type Unit } from '../domain/chargers';
import { distanceM } from '../domain/direction';
import { tzOffsetMinutes } from '../domain/time';
import { chargeStrings as s } from './chargeStrings';

export type Spot = { lat: number; lon: number };
/** Where distances start when the phone won't say where it is. */
export const HACKENSACK: Spot = { lat: 40.8871, lon: -74.0411 };
/** A fix the phone is this sure of is its exact place: a phone's GPS in the open, not the rough place cell towers give first. */
export const SURE_M = 20;
/** A place the phone gave, and how far off it says that may be. */
export type Placed = Spot & { accuracyM: number };
/** Two fixes nearer than this are one place. */
const SAME_M = 10;
/** Whether a new fix says more than the one in use: it is surer and not the same spot, or it is somewhere else for certain.
 *  A rougher fix that could be the same place changes nothing, so a good place is never traded for a worse one. */
export function tellsMore(held: Placed | undefined, next: Placed): boolean {
  if (!held) return true;
  const apart = distanceM(held, next);
  return next.accuracyM < held.accuracyM ? apart >= SAME_M : apart > held.accuracyM + next.accuracyM;
}
/** The place to use after a new fix. One that says no more but agrees with the place in use still makes it as sure as that fix is,
 *  so a rougher one later can't take its place. */
export function afterFix(held: Placed | undefined, next: Placed): Placed {
  if (!held || tellsMore(held, next)) return next;
  return next.accuracyM < held.accuracyM ? { ...held, accuracyM: next.accuracyM } : held;
}
export const MILE_M = 1609.344;
const EASTERN = 'America/New_York', DAY = 86_400_000;
/** A price last checked longer ago than this has its date in red. */
const OLD = 30 * DAY;

export interface Cost {
  big: string; unit: string;
  /** "Updated Dec 27", or '' when nobody knows; and whether that is long ago. */
  updated: string; aged: boolean;
  /** To sort by, fees counted: no price, or closed, goes last. */
  rank: number;
  /** What Details says, one charge each. */
  lines: [name: string, says: string][];
}

const money = (n: number) => `$${n.toFixed(2)}`;
const day = (at: number, year: boolean) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(year && { year: 'numeric' }), timeZone: EASTERN });
/** Every station listed is on Eastern time, wherever the phone is: "HH:MM". */
export function easternClock(now: number) {
  const minutes = Math.floor(now / 60_000 + tzOffsetMinutes(now, EASTERN)) % 1440;
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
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
const SESSION = /^\$([\d.]+) (?:session|connection) fee$/, PLUS_SESSION = /^Plus \$[\d.]+ (?:session|connection) fee(?:, |$)/;
const listedFee = (r: Charger) => Number(r.tags.map(tag => SESSION.exec(tag)?.[1]).find(Boolean) ?? 0);
/** The list's own fee, as this rider pays it. */
const connectionFee = (r: Charger, member: boolean) => { const fee = listedFee(r); return member && fee === 0.99 ? 0.49 : fee; };

/** ChargePoint adds its own fee to every paid stop, about half of it with an account (chargepoint.com/support/faqs; amounts as the owner saw them, Dec 29, 2026). */
export const POINT = 'ChargePoint';
const span = ([from, to]: Hours | [string, string]) => ` ${hour(from)} to ${hour(to)}`;
/** Whether some of the day is in no one's hours. They never overlap, so each must be followed by one that starts where it ends. */
const gaps = (list: readonly Charge[]) => !!list[0]?.hours && !list.every(x => list.some(y => y !== x && y.hours?.[0] === x.hours?.[1]));
/** "$0.45/kWh, 8 AM to 8 PM; free other times" */
const charge = (list: readonly Charge[]) => list.map(({ rate, unit, hours }) => (rate ? money(rate) + s.units[unit] : s.free) + (hours ? `,${span(hours)}` : '')).join('; ') + (gaps(list) && list.some(x => x.rate) ? s.freeOther : '');

/** What else the list says about the cost, such as an idle fee or tax, without what the other lines already say. */
const extras = (r: Charger) => r.extras.filter(x => !/^By time of day|^Per-minute: /.test(x)).map(x => x.replace(PLUS_SESSION, '')).filter(Boolean);
const otherLine = (notes: string[]): Cost['lines'] => notes.length ? [[s.other, notes.join('. ')]] : [];

/** What the session fee line says when nobody knows one. */
const noFee = (r: Charger) => r.tags.includes(s.timeFees) ? s.mayApply : s.noneListed;

/** What it costs right now, in the few words a card has room for, and one line for each charge under Details. No fee is ever dropped. */
export function costNow(r: Charger, now: number, yours?: SeenPrice, /** Whether the rider has a ChargePoint account. */ account = false): Cost {
  const seen = Date.parse(r.seen), member = account && r.company === POINT;
  const updated = (at: number, typed = false) => s.updated(day(at, now - at > OLD), typed);
  // What someone saw there comes first. Once it is over 30 days old, a newer price from the list takes its place back.
  if (yours && !(now - yours.at > OLD && seen > yours.at && (r.price !== null || r.perMin !== null))) return { ...typedCost(r, now, yours, member), updated: updated(yours.at, true), aged: now - yours.at > OLD };
  const times = r.until !== undefined && now < r.until ? r.times : [], clock = easternClock(now), fee = connectionFee(r, member), min = r.perMin ?? 0;
  let price = r.price ?? (r.perMin === 0 ? 0 : null), unit = s.kwh, says = price === null ? s.noneListed : price === 0 ? s.free : money(price) + s.kwh, shape = (write: (n: number) => string) => write(price ?? 0);
  const at = times.find(([from, to]) => from <= clock && clock < to);
  if (at) {
    price = at[2]; unit = s.now;
    says = times.map(([from, to, n]) => money(n) + s.kwh + span([from, to])).join(', ');
  } else if (price !== null && ((r.low !== null && r.low < price) || r.top || r.times.length > 0)) {
    // Only the range is known, or only the highest price.
    const { low } = r, top = price;
    shape = low !== null && low < top ? write => `${write(low)}–${write(top)}` : write => s.upTo(write(top));
    says = shape(money) + s.kwh + s.varies;
  }
  // By the minute alone is a true price, so it stays. An amount nobody knows is never counted.
  const byMinute = price === null && min > 0, counted = price !== null && (fee > 0 || min > 0), known = price !== null || byMinute, free = price === 0 && !counted;
  const other = [...(r.company === 'Tesla' && price !== null ? [s.tesla] : []), ...extras(r)];
  return {
    big: byMinute ? money(min) : price === null ? s.noPrice : free ? s.free : shape(n => counted ? `~${money(allIn(r, n, fee, min))}` : money(n)).replace('–~', '–'),
    unit: byMinute ? s.perMinute : price === null || free ? '' : unit,
    updated: known && seen ? updated(seen) : '', aged: known && now - seen > OLD,
    rank: r.closed || !known ? Infinity : allIn(r, price ?? 0, fee, min),
    lines: [[s.electricity, says], [s.connection, fee ? money(fee) : s.noneListed], [s.session, min ? money(min) + s.perMinute : noFee(r)], ...otherLine(other)],
  };
}

function typedCost(row: Charger, now: number, yours: SeenPrice, member: boolean): Omit<Cost, 'updated' | 'aged'> {
  // A fee nobody typed is the list's. At a place the list prices only by the minute, that is its price and no fee.
  const { power, session = row.price !== null && row.perMin ? [{ rate: row.perMin, unit: 'min' as const }] : undefined } = yours;
  const typed = member ? yours.member ?? (yours.connect === 0.99 ? 0.49 : yours.connect) : yours.connect, fromList = connectionFee(row, member);
  // What counts at this time of day: outside its hours a charge is free. Where nothing is charged now, ChargePoint adds no fee of its own.
  const clock = easternClock(now), on = [...power, ...session ?? []].filter(x => inHours(x.hours, clock)), sum = (unit: Unit) => on.reduce((all, x) => x.unit === unit ? all + x.rate : all, 0);
  const fee = typed ?? (row.company === POINT && !on.some(x => x.rate) ? 0 : fromList), alone = sum('kWh'), rank = allIn(row, alone, fee + sum('flat'), sum('min') + sum('hour') / 60);
  return {
    big: rank ? (rank > alone ? '~' : '') + money(rank) : s.free, unit: rank ? s.kwh : '', rank: row.closed ? Infinity : rank,
    lines: [[s.electricity, charge(power)], [s.connection, typed === undefined ? fromList ? money(fromList) : s.noneListed : typed ? money(typed) : s.noFee],
      [s.session, session ? session.some(x => x.rate) ? charge(session) : s.noFee : noFee(row)], ...otherLine(extras(row))],
  };
}

/** Prices people saw, by station. */
export type SeenPrices = Readonly<Record<string, SeenPrice>>;
/** `miles` is always by road, and missing when no drive is known: a straight line never stands in for it. */
export interface Listed { row: Charger; cost: Cost; miles: number | undefined }

/** The stations in order. A longer drive than the limit is left out; one with no known drive goes last, since it may be one. */
export function listed(rows: readonly Charger[], drives: ReadonlyMap<string, number>, { miles: limit, order }: { miles: number; order: ChargerOrder }, now: number,
  yours: SeenPrices = {}, /** The prices the order goes by, so a card stays put under the thumb that just saved one. */ placed = yours, account = false,
  /** Some drives are still being measured: by price, those places keep their spots meanwhile. */ measuring = false): Listed[] {
  const costs = (row: Charger, mine: SeenPrices) => costNow(row, now, mine[row.id], account);
  return rows.map(row => ({ row, cost: costs(row, yours), rank: costs(row, placed).rank, miles: drives.get(row.id) })).filter(({ miles }) => miles === undefined || miles <= limit)
    // Two without a price are equal: Infinity minus Infinity is no order at all.
    .sort((a, b) => (measuring && order === 'cheapest' ? 0 : Number(a.miles === undefined) - Number(b.miles === undefined))
      || (order === 'cheapest' && a.rank !== b.rank ? a.rank - b.rank : 0) || (a.miles ?? 0) - (b.miles ?? 0))
    .map(({ row, cost, miles }) => ({ row, cost, miles }));
}
