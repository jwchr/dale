import { afterEach, expect, it, vi } from 'vitest';
import { askChargers, drivesTo } from '../../src/charge/chargeData';
import { costNow, easternClock, HACKENSACK, listed } from '../../src/charge/chargeList';
import { keepOff, keepYourPrice, placesOff, typedPrice, yourPrices, type Typed } from '../../src/charge/yourPrices';
import type { Charger } from '../../src/domain/chargers';
import { charger, LIST_AT, question } from '../helpers/chargers';

const now = Date.parse('2026-12-28T12:00:00Z'); // 7 AM Eastern
const card = (patch: Partial<Charger>, at = now) => { const { big, unit, note, more } = costNow(charger(1, { seen: '2026-12-27T12:00:00Z', ...patch }), at); return [big + unit, note, more]; };
const night: Charger['times'] = [['00:00', '08:00', 0.3], ['08:00', '20:00', 0.6], ['20:00', '24:00', 0.3]];
const signal = new AbortController().signal;
afterEach(() => { vi.restoreAllMocks(); });

it('says the price right now and when it changes, on Eastern time', () => {
  const priced = { price: 0.6, times: night, until: now + 1e9, top: true, tags: ['Varies by time', 'Idle fee'], extras: ['By time of day: $0.30–$0.60/kWh', '$0.40/min idle fee'] };
  expect(card(priced)).toEqual(['$0.30/kWh now', '$0.60 from 8 AM · Idle fee', '$0.40/min idle fee. Checked Dec 27']);
  expect(card(priced, now + 6 * 3_600_000)[0]).toBe('$0.60/kWh now');
  // At 9 PM the last window carries on past midnight at the same price, so the next change is 8 AM.
  expect(card(priced, now + 14 * 3_600_000).slice(0, 2)).toEqual(['$0.30/kWh now', '$0.60 from 8 AM · Idle fee']);
  // Several windows in a row at one price: the change is the first different one. All the same: nothing changes, so nothing is said.
  const flat = (...prices: number[]): Charger['times'] => prices.map((price, i) => [`${String(i * 6).padStart(2, '0')}:00`, `${String(i * 6 + 6).padStart(2, '0')}:00`, price]);
  expect(card({ ...priced, times: flat(0.3, 0.3, 0.3, 0.6) }).slice(0, 2)).toEqual(['$0.30/kWh now', '$0.60 from 6 PM · Idle fee']);
  expect(card({ ...priced, times: flat(0.3, 0.3, 0.3, 0.3) }).slice(0, 2)).toEqual(['$0.30/kWh now', 'Idle fee']);
  // 9 PM, and the times only count until midnight: tomorrow's 8 AM price is not promised.
  expect(card({ ...priced, until: now + 17 * 3_600_000 }, now + 14 * 3_600_000).slice(0, 2)).toEqual(['$0.30/kWh now', 'Varies by time · Idle fee']);
  expect(card({ ...priced, until: now + 3_600_000 })[1]).toBe('Varies by time · Idle fee'); // they run out just as it changes
  expect(card({ ...priced, until: now + 3_600_001 })[1]).toBe('$0.60 from 8 AM · Idle fee');
  const until = (end: string, at: string, times = night) => card({ ...priced, times, until: Date.parse(end) }, Date.parse(at))[1];
  expect(until('2026-12-28T13:00:01Z', '2026-12-28T12:00:59Z')).toBe('$0.60 from 8 AM · Idle fee'); // to the second
  // Within a day before the clocks change, hours repeat or go missing: no next price is named, even one that would be right.
  const early: Charger['times'] = [['00:00', '01:30', 0.3], ['01:30', '08:00', 0.6], ['08:00', '24:00', 0.9]], varies = 'Varies by time · Idle fee';
  for (const at of ['2026-10-31T06:00:00Z', '2026-11-01T04:30:00Z', '2026-11-01T05:45:00Z', '2026-03-07T07:00:00Z', '2026-03-08T06:00:00Z']) expect(until('2027-01-01T00:00:00Z', at, early), at).toBe(varies);
  // Just before that day, and as soon as the clocks have changed, it is back.
  for (const at of ['2026-10-31T05:45:00Z', '2026-11-01T06:15:00Z']) expect(until('2027-01-01T00:00:00Z', at, early), at).toMatch(/^\$0\.\d0 from /);
  expect(until('2027-01-01T00:00:00Z', '2026-11-01T06:15:00Z', early)).toBe('$0.60 from 1:30 AM · Idle fee');
  expect(until('2027-01-01T00:00:00Z', '2026-03-08T07:00:00Z', early)).toBe('$0.90 from 8 AM · Idle fee');
  // Times past their date say nothing about now: only the highest price is known.
  expect(card({ ...priced, until: now - 1 }).slice(0, 2)).toEqual(['Up to $0.60/kWh', 'Varies by time · Idle fee']);
  expect([easternClock(now), easternClock(Date.parse('2026-07-01T04:05:00Z'))]).toEqual(['07:00', '00:05']);
});

it('says a range, a price by the minute, free, unknown and old prices plainly', () => {
  expect(card({ price: 0.64, low: 0.48, top: true, tags: ['Varies by time'] })[0]).toBe('$0.48–$0.64/kWh');
  expect(card({ price: 0.64, top: true }).slice(0, 2)).toEqual(['Up to $0.64/kWh', 'Varies by time']);
  expect(card({ price: 0.5, low: 0.5 })).toEqual(['$0.50/kWh', '', 'Checked Dec 27']); // one price, not a range
  expect(card({ price: null, perMin: 0.5 })).toEqual(['$0.50/min', '', 'Comes to about $0.38/kWh for 40 kWh in 30 minutes. Checked Dec 27']);
  expect(card({ price: null, perMin: 0.5, seen: '2025-06-02T12:00:00Z' })[2]).toMatch(/Price from Jun 2, 2025, so it may have changed$/);
  expect(card({ price: 0 })[0]).toBe('Free');
  expect(card({ price: 0, seen: '2026-05-12T12:00:00Z' }).slice(0, 2)).toEqual(['Free', '']);
  expect(card({ price: 0.45, low: 0 })[0]).toBe('$0.00–$0.45/kWh');
  expect(card({ price: 0.6, perMin: 0.4 }).slice(0, 2)).toEqual(['~$0.90/kWh', 'With fees: $0.60/kWh + $0.40/min']);
  // $0 a minute is a known price, not a missing one.
  expect(costNow(charger(1, { price: null, perMin: 0 }), now)).toMatchObject({ big: '$0.00', unit: '/min', rank: 0 });
  expect(costNow(charger(1, { price: null, perMin: 0, tags: ['$2.00 session fee'] }), now)).toMatchObject({ big: '$0.00', rank: 0.05 });
  expect(card({ price: null, seen: '' })).toEqual(['Price not listed', '', '']);
  expect(card({ price: 0.5, seen: '2025-06-02T12:00:00Z' })).toEqual(['$0.50/kWh', '', 'Price from Jun 2, 2025, so it may have changed']);
  expect(card({ company: 'Tesla', price: 0.4 })[2]).toBe('Price for Tesla owners. Checked Dec 27');
});

it('marks a price not checked for a month as old, and says how old', () => {
  const old = (seen: string, patch: Partial<Charger> = {}) => costNow(charger(1, { seen, ...patch }), now).old;
  expect(old('2026-05-13T12:00:00Z')).toBe('Price is 7 months old');
  expect(old('2026-11-27T12:00:00Z')).toBe('Price is 1 month old');
  expect(old('2025-06-02T12:00:00Z')).toBe('Price is 18 months old');
  expect(old('2026-05-13T12:00:00Z', { price: 0 })).toBe('Price is 7 months old');
  expect(old('2026-05-13T12:00:00Z', { price: null, perMin: 0.5 })).toBe('Price is 7 months old');
  expect(old('2026-05-13T12:00:00Z', { price: null })).toBe(''); // no price to doubt
  expect([old('2026-12-01T12:00:00Z'), old('')]).toEqual(['', '']);
});

it('orders by price now, then by road miles, and drops a place that is a longer drive than the limit', () => {
  const rows = [charger(1, { price: 0.5 }), charger(2, { price: 0.6, times: night, until: now + 1e9 }), charger(3, { price: null }), charger(4, { price: null }), charger(5, { price: 0.1, closed: true }), charger(6, { price: 0.2 }), charger(7, { price: 0.5 })];
  const drives = new Map([4, 5, 9, 3, 1, 11, 2].map((miles, i) => [`made-up-${i + 1}`, miles]));
  const ids = (order: 'cheapest' | 'nearest') => listed(rows, drives, { miles: 10, order }, now).map(({ row }) => row.id.slice(8)).join('');
  expect(ids('cheapest')).toBe('271543');
  expect(ids('nearest')).toBe('574123');
});

it('never gives a distance that is not by road: a place with no known drive has none, and goes last', () => {
  const rows = [charger(1, { price: 0.1 }), charger(2, { price: 0.5 }), charger(3, { price: 0.4 })], drives = new Map([['made-up-2', 3], ['made-up-3', 6]]);
  const seen = (order: 'cheapest' | 'nearest') => listed(rows, drives, { miles: 10, order }, now).map(({ row, miles }) => [row.id.slice(8), miles]);
  expect(seen('cheapest')).toEqual([['3', 6], ['2', 3], ['1', undefined]]);
  expect(seen('nearest')).toEqual([['2', 3], ['3', 6], ['1', undefined]]);
});

it('asks Dale for one place, and tells too often apart from no answer', async () => {
  const reply = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status }));
  const good = reply(200, { at: LIST_AT, rows: [charger(1)] });
  expect(await askChargers('https://dale.test', question, signal, good)).toEqual({ at: LIST_AT, rows: [charger(1)] });
  const [url, init] = good.mock.calls[0] as unknown as [URL, RequestInit];
  expect([String(url), init.method, init.body]).toEqual(['https://dale.test/v1/chargers', 'POST', JSON.stringify(question)]); // the place is never in the address
  expect(await askChargers('https://dale.test', question, signal, reply(429, {}))).toBe('busy');
  for (const bad of [reply(503, {}), reply(200, { rows: 'x' }), reply(200, { at: 9e15, rows: [charger(1)] }), vi.fn(async () => { throw new Error('offline'); })]) expect(await askChargers('https://dale.test', question, signal, bad)).toBeUndefined();
});

it('measures drives on the phone first and asks the server only for the rest, anywhere in the four states', async () => {
  const rows = [charger(1), charger(2, { lat: 41.76, lon: -72.67 }), charger(3, { lat: 42.89, lon: -78.88 })], hartford = { lat: 41.763, lon: -72.674 };
  const server = vi.fn(async () => ({ state: 'complete' as const, answer: { askedAt: 1, stops: [{ id: '0', driveMin: 9, driveMeters: 16093.44, driveMiles: 10, walkMin: null }] } }));
  const drives = await drivesTo('https://dale.test', hartford, rows, signal, now, async () => [2.5, undefined, undefined], server);
  expect([...drives]).toEqual([['made-up-1', 2.5], ['made-up-2', 10]]);
  // Short ids, no walking times (they make the answer about 9 seconds slower), and nothing is kept on the phone.
  expect(server.mock.calls).toMatchObject([[{ origin: hartford, stops: [{ id: '0', lat: 41.76 }, { id: '1', lat: 42.89 }], home: false, walk: false, store: undefined }]]);
});

it('keeps the drives it has when the road service fails', async () => {
  const down = async () => { throw new Error('down'); };
  expect([...await drivesTo('https://dale.test', HACKENSACK, [charger(1), charger(2)], signal, now, async () => [2.5], down)]).toEqual([['made-up-1', 2.5]]);
});

const DAY = 86_400_000;
const mine = (patch: Partial<Charger>, price = 0.45, at = now, more: Partial<Typed> = {}) => {
  const row = charger(1, { seen: '2026-12-27T12:00:00Z', ...patch });
  return listed([row], new Map([[row.id, 1]]), { miles: 10, order: 'cheapest' }, now, { [row.id]: { price, per: 'kWh', at, ...more } })[0]!.cost;
};

it('puts a price you saw first, and keeps the list\u2019s own price and every fee', () => {
  expect(mine({ price: 0.5, tags: ['$0.99 session fee'], extras: ['Plus $0.99 session fee'] })).toEqual({ big: '~$0.47', unit: '/kWh', old: '', rank: 0.45 + 0.99 / 40,
    note: 'You saw this Dec 28 · With fees: $0.45/kWh + $0.99 session fee', more: 'Fees are spread over 40 kWh. The list says $0.50/kWh. Plus $0.99 session fee. Checked Dec 27' });
  expect(mine({ price: null, seen: '' }, 0)).toEqual({ big: 'Free', unit: '', old: '', rank: 0, note: 'You saw this Dec 28', more: '' });
  // The list's next price goes under Details with the list's own: beside theirs it would promise a change to it.
  expect(mine({ price: 0.6, times: night, until: now + 1e9, tags: ['Varies by time', 'Idle fee'] })).toMatchObject({ big: '$0.45', unit: '/kWh',
    note: 'You saw this Dec 28 · Varies by time · Idle fee', more: 'The list says $0.30/kWh now, $0.60 from 8 AM. Checked Dec 27' });
  expect(mine({ price: 0.6, top: true }).more).toMatch(/^The list says up to \$0\.60\/kWh\. /);
  expect(mine({ closed: true }).rank).toBe(Infinity);
  expect(mine({ price: null, perMin: 0.3 }, 0.4, now, { per: 'min' })).toMatchObject({ big: '$0.40', unit: '/min', rank: 0.3 });
  expect(mine({ price: null, perMin: 0.3 }, 0, now, { per: 'min' })).toMatchObject({ big: 'Free', unit: '', rank: 0 });
});

it('takes the fees you saw with a price, in place of the list\u2019s, and counts them', () => {
  const point = { price: 0.5, tags: ['$0.99 session fee', 'Idle fee', 'Time fees possible'], extras: ['Plus $0.99 session fee'] };
  expect(mine(point, 0.4, now, { session: 1.5, min: 0.1 })).toMatchObject({ big: '~$0.51', unit: '/kWh', rank: 0.4 + (1.5 + 0.1 * 30) / 40,
    note: 'You saw this Dec 28 · With fees: $0.40/kWh + $1.50 session fee + $0.10/min · Idle fee', more: 'Fees are spread over 40 kWh in 30 minutes. The list says $0.50/kWh. Plus $0.99 session fee. Checked Dec 27' });
  // 0 says there is no such fee; one left empty leaves the list's word standing.
  expect(mine(point, 0.4, now, { session: 0 })).toMatchObject({ rank: 0.4, note: 'You saw this Dec 28 · Idle fee · Time fees possible' });
  expect(mine(point, 0.4, now, { min: 0 }).note).toBe('You saw this Dec 28 · With fees: $0.40/kWh + $0.99 session fee · Idle fee');
  expect(mine({ price: 0.5, tags: ['$1.00 connection fee'] }, 0.4).note).toBe('You saw this Dec 28 · With fees: $0.40/kWh + $1.00 connection fee'); // the list's own word for it
  const timed = { price: 0.5, perMin: 0.2 };
  expect(mine(timed, 0.4)).toMatchObject({ rank: 0.4 + 0.2 * 30 / 40, note: 'You saw this Dec 28 · With fees: $0.40/kWh + $0.20/min' });
  expect(mine(timed, 0.4, now, { min: 0 })).toMatchObject({ rank: 0.4, note: 'You saw this Dec 28' });
  expect(mine(timed, 0.4, now, { min: 0.1 }).rank).toBe(0.4 + 0.1 * 30 / 40);
  expect(mine({ price: null, perMin: 0.3 }, 0.4)).toMatchObject({ big: '$0.40', unit: '/kWh', rank: 0.4 }); // that was its price, not a fee
  // A slow charger takes longer, so the minutes cost more. Nothing is free with a fee on it.
  expect(mine({ kw: 50 }, 0, now, { min: 0.1 })).toMatchObject({ big: '~$0.12', unit: '/kWh', rank: 0.1 * 48 / 40, more: expect.stringContaining('over 40 kWh in 48 minutes') as string });
  expect(mine({ price: null, perMin: 0.3 }, 0.4, now, { per: 'min', session: 1 })).toMatchObject({ big: '$0.40', unit: '/min', note: 'You saw this Dec 28 · $1.00 session fee', rank: (1 + 0.4 * 30) / 40 });
  expect(mine({ price: 0.5, seen: new Date(now - DAY).toISOString() }, 0.4, now - 40 * DAY, { session: 1, min: 0.1 }).more).toMatch(/You saw \$0\.40\/kWh, \$1\.00 session fee, \$0\.10\/min on Nov 18, 2026$/);
});

it('counts fees of a known amount in the big number, whatever kind of price it is', () => {
  const fee = { tags: ['$2.00 session fee'], extras: ['Plus $2.00 session fee'] }, short = (patch: Partial<Charger>) => card({ ...fee, ...patch }).slice(0, 2);
  expect(card({ ...fee, price: 0.4 })).toEqual(['~$0.45/kWh', 'With fees: $0.40/kWh + $2.00 session fee', 'Fees are spread over 40 kWh. Checked Dec 27']);
  expect(short({ price: 0.6, low: 0.3 })).toEqual(['~$0.35–$0.65/kWh', 'With fees: $0.30–$0.60/kWh + $2.00 session fee · Varies by time']);
  expect(short({ price: 0.6, top: true })).toEqual(['Up to ~$0.65/kWh', 'With fees: up to $0.60/kWh + $2.00 session fee · Varies by time']);
  expect(short({ price: 0.6, times: night, until: now + 1e9 })).toEqual(['~$0.35/kWh now', 'With fees: $0.30/kWh + $2.00 session fee · ~$0.65 from 8 AM']);
  expect(short({ price: 0 })).toEqual(['~$0.05/kWh', 'With fees: $0.00/kWh + $2.00 session fee']);
  // By the minute alone is a true price, so it stays. An amount nobody knows is never counted.
  expect(short({ price: null, perMin: 0.4 })).toEqual(['$0.40/min', '$2.00 session fee']);
  expect(short({ price: 0.4, tags: ['Time fees possible', 'Idle fee'] })).toEqual(['$0.40/kWh', 'Time fees possible · Idle fee']);
  expect(short({ price: null })).toEqual(['Price not listed', '$2.00 session fee']);
});

it('keeps places marked as not available by name, and drops damaged ones', () => {
  const store = new Map<string, string>([['dale.charge.off.v1', JSON.stringify({ a: 'Example Charge', b: '', c: 5 })]]);
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
  try {
    expect(placesOff()).toEqual({ a: 'Example Charge' });
    expect(keepOff('d', 'Sample Power')).toEqual({ all: { a: 'Example Charge', d: 'Sample Power' }, kept: true });
    expect(keepOff('a', undefined).all).toEqual({ d: 'Sample Power' });
    expect(yourPrices()).toEqual({}); // the two never mix
  } finally { vi.unstubAllGlobals(); }
});

it('puts the cheapest first with the fees counted, whoever says them', () => {
  const rows = [charger(1, { price: 0.4, tags: ['$2.00 session fee'] }), charger(2, { price: 0.44 }), charger(3, { price: null, perMin: 0.5 }), charger(4, { price: null }), charger(5, { price: 0.3 })];
  const order = listed(rows, new Map(rows.map(row => [row.id, 1])), { miles: 10, order: 'cheapest' }, now, { 'made-up-5': { price: 0.3, per: 'kWh', min: 0.3, at: now } });
  expect(order.map(({ row }) => row.id.at(-1))).toEqual(['3', '2', '1', '5', '4']);
});

it('marks a price you saw once it is old, and gives way to a newer one from the list', () => {
  const seen = (days: number) => new Date(now - days * DAY).toISOString();
  expect(mine({ seen: seen(200) }, 0.45, now - 40 * DAY)).toMatchObject({ big: '$0.45', old: 'Price is 1 month old', note: 'You saw this Nov 18, 2026' });
  const newer = mine({ price: 0.5, seen: seen(2) }, 0.45, now - 40 * DAY);
  expect(newer).toMatchObject({ big: '$0.50', old: '', rank: 0.5 });
  expect(newer.more).toMatch(/You saw \$0\.45\/kWh on Nov 18, 2026$/);
  expect(mine({ price: 0.5, seen: seen(2) }, 0.45, now - 29 * DAY).big).toBe('$0.45');
  expect(mine({ price: 0, seen: seen(2) }, 0.45, now - 40 * DAY).big).toBe('Free');
  // Newer, but with no price: nothing to give way to.
  expect(mine({ price: null, seen: seen(2) }, 0.45, now - 40 * DAY)).toMatchObject({ big: '$0.45', old: 'Price is 1 month old', rank: 0.45 });
});

it('leaves the order alone until the next list when a price is saved', () => {
  const rows = [charger(1, { price: 0.3 }), charger(2, { price: 0.5 })], drives = new Map(rows.map(row => [row.id, 1])), yours = { 'made-up-2': { price: 0.1, per: 'kWh' as const, at: now } };
  const order = (placed?: typeof yours | object) => listed(rows, drives, { miles: 10, order: 'cheapest' }, now, yours, placed as typeof yours).map(({ cost }) => cost.big);
  expect(order({})).toEqual(['$0.30', '$0.10']);
  expect(order()).toEqual(['$0.10', '$0.30']);
});

it('reads the ways a price gets typed, and nothing else', () => {
  expect(['0.45', '.45', ' $0.45 ', '0,45', '1', '0', '0.455', '5'].map(text => typedPrice(text))).toEqual([0.45, 0.45, 0.45, 0.45, 1, 0, 0.46, 5]);
  for (const bad of ['', ' ', '$', '45', '5.01', '-1', '1e-1', '0.4.5', 'free', '.']) expect(typedPrice(bad), bad).toBeUndefined();
  expect([typedPrice('20', 20), typedPrice('20.01', 20)]).toEqual([20, undefined]);
});

it('keeps the prices you saw on this phone, and drops damaged ones', () => {
  const store = new Map<string, string>(), key = 'dale.charge.seen.v1', good = { price: 0.45, per: 'kWh' as const, at: now };
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } });
  try {
    expect(keepYourPrice('a', good)).toEqual({ all: { a: good }, kept: true });
    store.set(key, JSON.stringify({ a: good, b: { ...good, price: 0.3 } })); // saved by another open Dale
    expect(Object.keys(keepYourPrice('c', good).all)).toEqual(['a', 'b', 'c']);
    expect(Object.keys(keepYourPrice('a', undefined).all)).toEqual(['b', 'c']);
    store.delete(key); // another open Dale removed them all
    expect(Object.keys(keepYourPrice('c', good).all)).toEqual(['c']);
    store.set(key, JSON.stringify({ a: good, g: { ...good, session: 0.99, min: 0 }, h: { ...good, session: 21 }, i: { ...good, min: '1' }, b: { ...good, price: '0.3' }, c: { ...good, price: 9 }, d: null, e: { ...good, at: 1e99 }, f: { ...good, per: 'mile' } }));
    expect(yourPrices()).toEqual({ a: good, g: { ...good, session: 0.99, min: 0 } });
    for (const damaged of ['{', 'null', '5']) { store.set(key, damaged); expect(yourPrices()).toEqual({}); }
  } finally { vi.unstubAllGlobals(); }
});

it('holds on to what a full phone won\u2019t keep until Dale closes, and saves it all once there is room', () => {
  const good = { price: 0.45, per: 'kWh' as const, at: now }, changed = { ...good, price: 0.5 };
  let held = JSON.stringify({ a: good, b: good }), full = true;
  vi.stubGlobal('localStorage', { getItem: () => held, setItem: (_: string, v: string) => { if (full) throw new Error('full'); held = v; } });
  try {
    expect(keepYourPrice('a', changed)).toEqual({ all: { a: changed, b: good }, kept: false });
    expect(keepYourPrice('b', undefined).all).toEqual({ a: changed });
    expect(yourPrices()).toEqual({ a: changed }); // back from the Bus tab, which starts Charge over
    full = false;
    expect(keepYourPrice('c', good)).toEqual({ all: { a: changed, c: good }, kept: true });
    expect(JSON.parse(held)).toEqual({ a: changed, c: good });
    held = '{}'; // and then the phone is asked again
    expect(yourPrices()).toEqual({});
  } finally { vi.unstubAllGlobals(); }
});
