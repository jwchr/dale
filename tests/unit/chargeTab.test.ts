import { afterEach, expect, it, vi } from 'vitest';
import { askChargers, drivesTo } from '../../src/charge/chargeData';
import { costNow, easternClock, HACKENSACK, listed } from '../../src/charge/chargeList';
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
  expect(card({ price: null, perMin: 0.5 })).toEqual(['$0.50/min', '', 'Checked Dec 27']);
  expect(card({ price: null, perMin: 0.5, seen: '2025-06-02T12:00:00Z' })[2]).toBe('Price from Jun 2, 2025, so it may have changed');
  expect(card({ price: 0 })[0]).toBe('Free');
  expect(card({ price: 0, seen: '2026-05-12T12:00:00Z' }).slice(0, 2)).toEqual(['Free', '']);
  expect(card({ price: 0.45, low: 0 })[0]).toBe('$0.00–$0.45/kWh');
  expect(card({ price: 0.6, perMin: 0.5 })[0]).toBe('$0.60/kWh');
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
