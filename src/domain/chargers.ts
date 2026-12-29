/**
 * Fast chargers near one place, for the Charge tab (D132). The list and its prices belong to DCFC Tracker and are kept by
 * the private Dale Drive Worker. Dale's Worker asks it for one place at a time and passes on only the fields named here.
 */
export const CHARGERS_PATH = '/v1/chargers';
export const CHARGER_MILES = 25, CHARGER_ROWS = 40;
const ORDERS = ['cheapest', 'nearest'] as const;
export type ChargerOrder = (typeof ORDERS)[number];
export interface ChargerQuery { lat: number; lon: number; miles: number; leaveOutNyc: boolean; order: ChargerOrder;
  /** From signing in. Without a good one the answer is public prices only. */
  key?: string }

export interface Charger {
  id: string; company: string; street: string; city: string; lat: number; lon: number;
  /** How many fast chargers, and the strongest one's power when the list says. */
  stalls: number; kw: number | null;
  /** True when it has the car's own plug; false when it needs the CCS adapter. */
  nacs: boolean;
  /** True inside New York City. */
  nyc: boolean;
  /** Dollars per kWh, or null when the list has no price per kWh. */
  price: number | null;
  /** The lowest price of a known range that ends at `price`, or null. */
  low: number | null;
  /** Dollars per minute, for the few stations priced that way, or null. */
  perMin: number | null;
  /** Price by time of day, "HH:MM" Eastern, covering 00:00 to 24:00; empty when one price holds all day or it isn't known. */
  times: [from: string, to: string, price: number][];
  /** `times` counts only until then. Always there when `times` is not empty. */
  until?: number;
  /** `price` is the highest of several by time of day. */
  top: boolean;
  /** What else the list says about the price, as written there. */
  extras: string[];
  /** The fees in a few words each, such as "Idle fee". */
  tags: string[];
  /** When the price was last checked, or '' when the list doesn't say. */
  seen: string;
  closed: boolean;
  /** The price someone saw there and typed in, from the one list everybody signed in shares. */
  mine?: SeenPrice;
}
/** "HH:MM" Eastern, the end not included; an end before the start runs past midnight. */
export type Hours = [from: string, to: string];
export type Unit = 'kWh' | 'hour' | 'min' | 'flat';
/** Dollars for each kWh, hour or minute, or `flat` for the whole stop. */
export interface Charge { rate: number; unit: Unit; hours?: Hours }
/** One charge for all day, or one for each part of it. Outside every one's hours it is free. A fee that is missing is the list's; 0 says there is none. */
export interface Typed {
  /** The electricity. */
  power: Charge[]; session?: Charge[];
  /** The flat connection fee, and the same with an account. */
  connect?: number; member?: number;
}
/** `at` is the day someone typed it in, never the time. */
export interface SeenPrice extends Typed { at: number }
/** `off`: places marked as not available, by name, so they can be put back. Their rows are left out. Both `off` and `mine` come only when `signedIn`. */
export interface ChargerAnswer { at: number; signedIn: boolean; rows: Charger[]; off: { id: string; name: string }[] }

/** A change to the shared list, only with a key from signing in. A `price` of null takes one away; `at` is for one kept on a phone from before. */
export const CHARGER_CHANGE_PATH = '/v1/chargers/change';
export type ChargerChange = { key: string; id: string } & ({ off: boolean } | { price: Typed | null; at?: number });
export type ChargerChanged = { ok: true; mine?: SeenPrice } | { ok: false; why: 'key' | 'gone' | 'invalid' };

/** The way back from Google brings a code. With the secret this phone made before it left, once, it buys a key. */
export const CHARGER_SIGN_IN_PATH = '/v1/chargers/sign-in', CHARGER_SIGN_OUT_PATH = '/v1/chargers/sign-out';
export interface ChargerSignIn { code: string; secret: string }
export type ChargerSignedIn = { ok: true; key: string } | { ok: false };

/** Dale's Worker answers for New Jersey, New York, Connecticut and Pennsylvania: chargers and road times alike. */
export const inServedArea = (lat: unknown, lon: unknown) => typeof lat === 'number' && lat >= 38.5 && lat <= 45.1 && typeof lon === 'number' && lon >= -80.6 && lon <= -71.7;

/** The question as Dale's Worker passes it on, the place rounded to about a block, or undefined when it isn't one. */
export function chargerQuery(value: unknown): ChargerQuery | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { lat, lon, miles, leaveOutNyc, order, key } = value as Partial<ChargerQuery>;
  if (!inServedArea(lat, lon) || !Number.isInteger(miles) || miles! < 1 || miles! > CHARGER_MILES
    || typeof leaveOutNyc !== 'boolean' || !ORDERS.includes(order!)) return undefined;
  const block = (n: number) => Math.round(n * 1000) / 1000;
  return { lat: block(lat!), lon: block(lon!), miles: miles!, leaveOutNyc, order: order!, ...(token(key) && { key }) }; // one that isn't a key is as good as none
}

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
/** A code, a secret or a key: random, in letters that need no escaping. */
const token = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{20,100}$/.test(value);
const money = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value < 100;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 10_000;

const upTo = (most: number, n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= most;
const hours = (value: unknown): value is Hours => Array.isArray(value) && value.length === 2 && value.every(t => typeof t === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)) && value[0] !== value[1];
const LAST_DATE = 8.64e15;
/** The most each can be, in dollars. More is cents typed as dollars, or a whole bill. */
export const HIGHEST: Record<Unit, number> = { kWh: 5, min: 5, hour: 60, flat: 50 }, HIGHEST_FEE = 20, MOST_PARTS = 6;
export const inHours = (within: Hours | undefined, clock: string) => !within || (within[0] < within[1] ? within[0] <= clock && clock < within[1] : clock >= within[0] || clock < within[1]);
export const overlap = (a: Hours | undefined, b: Hours | undefined) => !a || !b || inHours(a, b[0]) || inHours(b, a[0]);
function charges(value: unknown): Charge[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MOST_PARTS) return undefined;
  const list: Charge[] = [];
  for (const x of value as (Partial<Charge> | null)[]) {
    if (!x || typeof x !== 'object') return undefined;
    const { rate, unit, hours: within } = x;
    if (typeof unit !== 'string' || !Object.hasOwn(HIGHEST, unit) || !upTo(HIGHEST[unit], rate) || !(within === undefined ? value.length === 1 : hours(within)) || list.some(y => overlap(y.hours, within))) return undefined;
    list.push({ rate, unit, ...(within && { hours: within }) });
  }
  return list;
}
/** A price as someone typed it, the named fields only, or undefined when any of it isn't one. */
export function typedOf(value: unknown): Typed | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { connect, member, ...rest } = value as Partial<Typed>, power = charges(rest.power), session = rest.session === undefined ? undefined : charges(rest.session);
  if (!power || (rest.session !== undefined && !session) || ![connect, member].every(n => n === undefined || upTo(HIGHEST_FEE, n))) return undefined;
  return { power, ...(session && { session }), ...(connect !== undefined && { connect }), ...(member !== undefined && { member }) };
}
export function seenPrice(value: unknown): SeenPrice | undefined {
  const typed = typedOf(value), at = (value as Partial<SeenPrice> | undefined)?.at;
  return typed && upTo(LAST_DATE, at) && at > 0 ? { ...typed, at } : undefined;
}
export function chargerChange(value: unknown): ChargerChange | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { key, id, off, price, at } = value as Record<string, unknown>;
  if (!token(key) || !text(id, 80) || !id) return undefined;
  if (off !== undefined) return typeof off === 'boolean' ? { key, id, off } : undefined;
  if (price === null) return { key, id, price };
  const typed = typedOf(price);
  return typed && { key, id, price: typed, ...(upTo(LAST_DATE, at) && at > 0 && { at }) };
}
export function chargerChanged(value: unknown): ChargerChanged | undefined {
  const { ok, why, mine } = (value ?? {}) as { ok?: unknown; why?: unknown; mine?: unknown };
  if (ok === false) return why === 'key' || why === 'gone' || why === 'invalid' ? { ok, why } : undefined;
  const seen = seenPrice(mine);
  return ok === true ? { ok, ...(seen && { mine: seen }) } : undefined;
}

export function chargerSignIn(value: unknown): ChargerSignIn | undefined {
  const { code, secret } = (value ?? {}) as Partial<ChargerSignIn>;
  return token(code) && token(secret) ? { code, secret } : undefined;
}
export function chargerSignedIn(value: unknown): ChargerSignedIn | undefined {
  const { ok, key } = (value ?? {}) as { ok?: unknown; key?: unknown };
  return ok === true && token(key) ? { ok, key } : ok === false ? { ok } : undefined;
}
/** The key to end, alone. */
export function chargerSignOut(value: unknown): string | undefined {
  const { key } = (value ?? {}) as { key?: unknown };
  return token(key) ? key : undefined;
}

/** At most 8 short texts; anything else in the list is left out. */
const texts = (value: unknown) => Array.isArray(value) ? value.filter((x): x is string => text(x, 300)).slice(0, 8) : [];

/** Windows that run through the whole day without a gap. Anything else can't say what it costs now, so it is left out. */
function dayOf(value: unknown): Charger['times'] {
  if (!Array.isArray(value) || value.length > 48) return [];
  const times: Charger['times'] = [];
  let upTo = '00:00';
  for (const window of value) {
    if (!Array.isArray(window) || window.length !== 3) return [];
    const [from, to, price] = window as unknown[];
    if (from !== upTo || typeof to !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(to) || to <= upTo || !money(price)) return [];
    times.push([upTo, to, price]);
    upTo = to;
  }
  return upTo === '24:00' ? times : [];
}

/** What someone typed is passed on only to someone signed in, whatever Dale Drive sent. */
function chargerRow(value: unknown, signedIn: boolean): Charger | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const r = value as Record<string, unknown>;
  const id = typeof r.id === 'number' ? String(r.id) : r.id;
  if (!text(id, 80) || !id || !text(r.company, 80) || !r.company || !text(r.street, 200) || !text(r.city, 80) || !inServedArea(r.lat, r.lon)
    || !count(r.stalls) || typeof r.nacs !== 'boolean' || typeof r.nyc !== 'boolean' || (r.price !== null && !money(r.price))) return undefined;
  const mine = signedIn ? seenPrice(r.mine) : undefined;
  const until = Number.isSafeInteger(r.until) ? r.until as number : undefined, times = until === undefined ? [] : dayOf(r.times);
  return { id, company: r.company, street: r.street, city: r.city, lat: r.lat as number, lon: r.lon as number, stalls: r.stalls,
    kw: count(r.kw) ? r.kw : null, nacs: r.nacs, nyc: r.nyc, price: r.price,
    low: money(r.low) && r.price !== null && r.low <= r.price ? r.low : null, perMin: money(r.perMin) ? r.perMin : null, times, ...(times.length > 0 && { until }),
    // Times that had to be dropped still mean the price changes through the day.
    top: r.top === true || (!times.length && Array.isArray(r.times) && r.times.length > 0),
    extras: texts(r.extras), tags: texts(r.tags),
    seen: text(r.seen, 40) ? r.seen : '', closed: r.closed === true, ...(mine && { mine }) };
}

/** The named fields only, and only rows that make sense. Used by Dale's Worker on the way out and by the tab on the way in. */
export function chargerAnswer(value: unknown): ChargerAnswer | undefined {
  const { at, rows, off, signedIn } = (value ?? {}) as Record<'at' | 'rows' | 'off' | 'signedIn', unknown>, known = signedIn === true;
  if (!Number.isSafeInteger(at) || (at as number) <= 0 || !Array.isArray(rows)) return undefined;
  const good = rows.slice(0, CHARGER_ROWS).flatMap(row => chargerRow(row, known) ?? []);
  // Every row unreadable is a broken answer, never "no chargers here".
  return rows.length && !good.length ? undefined : { at: at as number, signedIn: known, rows: good,
    off: (known && Array.isArray(off) ? off : []).slice(0, 200).flatMap((x: unknown) => { const { id, name } = (x ?? {}) as { id?: unknown; name?: unknown }; return text(id, 80) && id && text(name, 400) && name ? [{ id, name }] : []; }) };
}
