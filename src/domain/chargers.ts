/**
 * Fast chargers near one place, for the Charge tab (D132). The list and its prices belong to DCFC Tracker and are kept by
 * the private Dale Drive Worker. Dale's Worker asks it for one place at a time and passes on only the fields named here.
 */
export const CHARGERS_PATH = '/v1/chargers';
export const CHARGER_MILES = 25, CHARGER_ROWS = 40;
const ORDERS = ['cheapest', 'nearest'] as const;
export type ChargerOrder = (typeof ORDERS)[number];
export interface ChargerQuery { lat: number; lon: number; miles: number; leaveOutNyc: boolean; order: ChargerOrder }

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
}
export interface ChargerAnswer { at: number; rows: Charger[] }

/** Dale's Worker answers for New Jersey, New York, Connecticut and Pennsylvania: chargers and road times alike. */
export const inServedArea = (lat: unknown, lon: unknown) => typeof lat === 'number' && lat >= 38.5 && lat <= 45.1 && typeof lon === 'number' && lon >= -80.6 && lon <= -71.7;

/** The question as Dale's Worker passes it on, the place rounded to about a block, or undefined when it isn't one. */
export function chargerQuery(value: unknown): ChargerQuery | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { lat, lon, miles, leaveOutNyc, order } = value as Partial<ChargerQuery>;
  if (!inServedArea(lat, lon) || !Number.isInteger(miles) || miles! < 1 || miles! > CHARGER_MILES
    || typeof leaveOutNyc !== 'boolean' || !ORDERS.includes(order!)) return undefined;
  const block = (n: number) => Math.round(n * 1000) / 1000;
  return { lat: block(lat!), lon: block(lon!), miles: miles!, leaveOutNyc, order: order! };
}

const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const money = (value: unknown): value is number => typeof value === 'number' && value >= 0 && value < 100;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 10_000;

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

function chargerRow(value: unknown): Charger | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const r = value as Record<string, unknown>;
  const id = typeof r.id === 'number' ? String(r.id) : r.id;
  if (!text(id, 80) || !id || !text(r.company, 80) || !r.company || !text(r.street, 200) || !text(r.city, 80) || !inServedArea(r.lat, r.lon)
    || !count(r.stalls) || typeof r.nacs !== 'boolean' || typeof r.nyc !== 'boolean' || (r.price !== null && !money(r.price))) return undefined;
  const until = Number.isSafeInteger(r.until) ? r.until as number : undefined, times = until === undefined ? [] : dayOf(r.times);
  return { id, company: r.company, street: r.street, city: r.city, lat: r.lat as number, lon: r.lon as number, stalls: r.stalls,
    kw: count(r.kw) ? r.kw : null, nacs: r.nacs, nyc: r.nyc, price: r.price,
    low: money(r.low) && r.price !== null && r.low <= r.price ? r.low : null, perMin: money(r.perMin) ? r.perMin : null, times, ...(times.length > 0 && { until }),
    // Times that had to be dropped still mean the price changes through the day.
    top: r.top === true || (!times.length && Array.isArray(r.times) && r.times.length > 0),
    extras: texts(r.extras), tags: texts(r.tags),
    seen: text(r.seen, 40) ? r.seen : '', closed: r.closed === true };
}

/** The named fields only, and only rows that make sense. Used by Dale's Worker on the way out and by the tab on the way in. */
export function chargerAnswer(value: unknown): ChargerAnswer | undefined {
  const { at, rows } = (value ?? {}) as { at?: unknown; rows?: unknown };
  if (!Number.isSafeInteger(at) || (at as number) <= 0 || !Array.isArray(rows)) return undefined;
  const good = rows.slice(0, CHARGER_ROWS).flatMap(row => chargerRow(row) ?? []);
  // Every row unreadable is a broken answer, never "no chargers here".
  return rows.length && !good.length ? undefined : { at: at as number, rows: good };
}
