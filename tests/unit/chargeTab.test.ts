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
  // Real moments, not counted hours: the two clock-change nights (25 and 23 hours long), and the seconds inside a minute.
  const until = (end: string, at: string) => card({ ...priced, until: Date.parse(end) }, Date.parse(at))[1];
  expect(until('2026-11-01T12:30:00Z', '2026-11-01T04:30:00Z')).toBe('Varies by time · Idle fee'); // ends 7:30 AM, before the 8 AM change
  expect(until('2026-11-01T13:00:01Z', '2026-11-01T04:30:00Z')).toBe('$0.60 from 8 AM · Idle fee');
  expect(until('2026-03-08T12:30:00Z', '2026-03-08T06:00:00Z')).toBe('$0.60 from 8 AM · Idle fee'); // ends 8:30 AM
  expect(until('2026-03-08T12:00:00Z', '2026-03-08T02:00:00Z')).toBe('Varies by time · Idle fee'); // asked the evening before
  expect(until('2026-12-28T13:00:01Z', '2026-12-28T12:00:59Z')).toBe('$0.60 from 8 AM · Idle fee');
  // In the fall 1:30 AM comes twice, and in the spring 2:30 AM doesn't come at all.
  const early = (mid: string, end: string, at: string) => card({ price: 0.6, times: [['00:00', mid, 0.3], [mid, '24:00', 0.6]], until: Date.parse(end) }, Date.parse(at))[1];
  expect(early('01:30', '2026-11-01T05:30:01Z', '2026-11-01T04:30:00Z')).toBe('$0.60 from 1:30 AM');
  expect(early('01:30', '2026-11-01T13:00:00Z', '2026-11-01T06:15:00Z')).toBe('$0.60 from 1:30 AM'); // the second 1:15 AM
  expect(early('02:30', '2026-03-08T07:00:00Z', '2026-03-08T06:00:00Z')).toBe('Varies by time');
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
  expect(card({ price: 0, seen: '2026-05-12T12:00:00Z' }).slice(0, 2)).toEqual(['Free', 'Price from May 12']);
  expect(card({ price: 0.45, low: 0 })[0]).toBe('$0.00–$0.45/kWh');
  expect(card({ price: 0.6, perMin: 0.5 })[0]).toBe('$0.60/kWh');
  expect(card({ price: null, seen: '' })).toEqual(['Price not listed', '', '']);
  expect(card({ price: 0.5, seen: '2025-06-02T12:00:00Z' })).toEqual(['$0.50/kWh', 'Price from Jun 2, 2025', 'Price from Jun 2, 2025, so it may have changed']);
  expect(card({ company: 'Tesla', price: 0.4 })[2]).toBe('Price for Tesla owners. Checked Dec 27');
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

it('measures drives on the phone first and asks the server only for the rest', async () => {
  const rows = [charger(1), charger(2), charger(3, { lat: 42 })], server = vi.fn(async () => ({ state: 'complete' as const, answer: { askedAt: 1, stops: [{ id: '0', driveMin: 9, driveMeters: 16093.44, driveMiles: 10, walkMin: null }] } }));
  const drives = await drivesTo('https://dale.test', HACKENSACK, rows, signal, now, async () => [2.5, undefined, undefined], server);
  expect([...drives]).toEqual([['made-up-1', 2.5], ['made-up-2', 10]]);
  // The station outside the road service's area is not asked about: it would refuse the whole question. Nothing is kept on the phone.
  expect(server.mock.calls[0]).toMatchObject([{ stops: [{ id: '0', lat: rows[1]!.lat }], home: false, store: undefined }]);
  expect((server.mock.calls as unknown as [{ stops: unknown[] }][])[0]![0].stops).toHaveLength(1);
});

it('keeps the drives it has when the road service fails', async () => {
  const down = async () => { throw new Error('down'); };
  expect([...await drivesTo('https://dale.test', HACKENSACK, [charger(1), charger(2)], signal, now, async () => [2.5], down)]).toEqual([['made-up-1', 2.5]]);
});
