import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askChargers, drivesTo, openRoads } from '../../src/charge/chargeData';
import { afterFix, costNow, easternClock, HACKENSACK, listed, SURE_M, tellsMore } from '../../src/charge/chargeList';
import { backFromSignIn, takeCode } from '../../src/charge/backFromSignIn';
import { beGuest, dropLeftover, finishSignIn, forgetKey, leftovers, readForm, sendChange, signInPage, signOut, typedPrice, who, type FormText, type Row } from '../../src/charge/yourPrices';
import type { Charger, Typed } from '../../src/domain/chargers';
import { charger, LIST_AT, question } from '../helpers/chargers';

const now = Date.parse('2026-12-28T12:00:00Z'); // 7 AM Eastern
const YESTERDAY = '2026-12-27T12:00:00Z';
/** The big price, and what Details says about electricity, the connection fee, the session fee and anything else. */
const card = (patch: Partial<Charger>, at = now) => { const { big, unit, lines } = costNow(charger(1, { seen: YESTERDAY, ...patch }), at); return [big + unit, ...lines.map(([, says]) => says)]; };
const night: Charger['times'] = [['00:00', '08:00', 0.3], ['08:00', '20:00', 0.6], ['20:00', '24:00', 0.3]];
const signal = new AbortController().signal;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('says the price right now and the whole day under Details, on Eastern time', () => {
  const priced = { price: 0.6, times: night, until: now + 1e9, top: true, tags: ['Varies by time', 'Idle fee'], extras: ['By time of day: $0.30–$0.60/kWh', '$0.40/min idle fee'] };
  const day = '$0.30/kWh midnight to 8 AM, $0.60/kWh 8 AM to 8 PM, $0.30/kWh 8 PM to midnight';
  expect(card(priced)).toEqual(['$0.30/kWh now', day, 'None listed', 'None listed', '$0.40/min idle fee']);
  expect(card(priced, now + 6 * 3_600_000)[0]).toBe('$0.60/kWh now');
  expect(card(priced, now + 14 * 3_600_000)[0]).toBe('$0.30/kWh now'); // 9 PM
  // Times past their date say nothing about now: only the highest price is known.
  expect(card({ ...priced, until: now - 1 }).slice(0, 2)).toEqual(['Up to $0.60/kWh', 'Up to $0.60/kWh, varies']);
  expect([easternClock(now), easternClock(Date.parse('2026-07-01T04:05:00Z'))]).toEqual(['07:00', '00:05']);
});

it('says a range, a price by the minute, free and unknown prices plainly', () => {
  expect(card({ price: 0.64, low: 0.48, top: true }).slice(0, 2)).toEqual(['$0.48–$0.64/kWh', '$0.48–$0.64/kWh, varies']);
  expect(card({ price: 0.5, low: 0.5 })).toEqual(['$0.50/kWh', '$0.50/kWh', 'None listed', 'None listed']); // one price, not a range
  expect(card({ price: null, perMin: 0.5 })).toEqual(['$0.50/min', 'None listed', 'None listed', '$0.50/min']);
  expect(card({ price: 0 }).slice(0, 2)).toEqual(['Free', 'Free']);
  expect(card({ price: 0.45, low: 0 })[0]).toBe('$0.00–$0.45/kWh');
  expect(card({ price: null, seen: '' })).toEqual(['Price not listed', 'None listed', 'None listed', 'None listed']);
  expect(card({ company: 'Tesla', price: 0.4 }).at(-1)).toBe('Price for Tesla owners');
  expect(card({ price: 0.4, tags: ['$0.99 session fee', 'Time fees possible'], extras: ['Plus $0.99 session fee', 'Plus $0.99 session fee, $0.40 idle fee', 'Price excludes tax'] }).slice(1)).toEqual(['$0.40/kWh', '$0.99', 'Not listed, may apply', '$0.40 idle fee. Price excludes tax']);
});

it('says when a price was updated, and which are old', () => {
  const updated = (seen: string, patch: Partial<Charger> = {}) => { const { updated, aged } = costNow(charger(1, { seen, ...patch }), now); return [updated, aged]; };
  expect(updated(YESTERDAY)).toEqual(['Updated Dec 27', false]);
  expect(updated('2026-06-07T12:00:00Z')).toEqual(['Updated Jun 7, 2026', true]);
  expect(updated('2026-06-07T12:00:00Z', { price: null, perMin: 0.5 })).toEqual(['Updated Jun 7, 2026', true]);
  expect(updated('2026-06-07T12:00:00Z', { price: null })).toEqual(['', false]); // no price to doubt
  expect(updated('')).toEqual(['', false]);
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
  expect(await askChargers('https://dale.test', question, signal, good)).toEqual({ at: LIST_AT, signedIn: false, rows: [charger(1)], off: [] });
  const [url, init] = good.mock.calls[0] as unknown as [URL, RequestInit];
  expect([String(url), init.method, init.body]).toEqual(['https://dale.test/v1/chargers', 'POST', JSON.stringify(question)]); // the place is never in the address
  expect(await askChargers('https://dale.test', question, signal, reply(429, {}))).toBe('busy');
  for (const bad of [reply(503, {}), reply(200, { rows: 'x' }), reply(200, { at: 9e15, rows: [charger(1)] }), vi.fn(async () => { throw new Error('offline'); })]) expect(await askChargers('https://dale.test', question, signal, bad)).toBeUndefined();
});

it('measures drives on the phone first and asks the server only for the rest, anywhere in the four states', async () => {
  const rows = [charger(1), charger(2, { lat: 41.76, lon: -72.67 }), charger(3, { lat: 42.89, lon: -78.88 })], hartford = { lat: 41.763, lon: -72.674 };
  const server = vi.fn(async () => ({ state: 'complete' as const, answer: { askedAt: 1, stops: [{ id: '0', driveMin: 9, driveMeters: 16093.44, driveMiles: 10, walkMin: null }] } }));
  const soFar = vi.fn(() => expect(server).not.toHaveBeenCalled());
  // The phone's own map measures from the exact place; the road service is asked from the block, which is all that leaves the phone.
  const exact = { lat: 41.76312, lon: -72.67388 }, onPhone = vi.fn(async (..._: unknown[]) => [2.5, undefined, undefined]);
  const drives = await drivesTo('https://dale.test', exact, hartford, rows, signal, now, onPhone, soFar, server);
  expect([...drives]).toEqual([['made-up-1', 2.5], ['made-up-2', 10]]);
  // The phone's own show before the server is asked, which takes it seconds.
  expect(soFar.mock.calls).toEqual([[new Map([['made-up-1', 2.5]])]]);
  // Short ids, no walking times (they make the answer about 9 seconds slower), and nothing is kept on the phone.
  expect(onPhone.mock.calls[0]![0]).toEqual(exact);
  expect(JSON.stringify(server.mock.calls)).not.toContain('41.76312');
  expect(server.mock.calls).toMatchObject([[{ origin: hartford, stops: [{ id: '0', lat: 41.76 }, { id: '1', lat: 42.89 }], home: false, walk: false, store: undefined }]]);
});

it('keeps the drives it has when the road service fails', async () => {
  const down = async () => { throw new Error('down'); };
  expect([...await drivesTo('https://dale.test', HACKENSACK, HACKENSACK, [charger(1), charger(2)], signal, now, async () => [2.5], undefined, down)]).toEqual([['made-up-1', 2.5]]);
});

it('says nothing early when the phone knows every drive', async () => {
  const soFar = vi.fn(), server = vi.fn();
  expect([...await drivesTo('https://dale.test', HACKENSACK, HACKENSACK, [charger(1)], signal, now, async () => [2.5], soFar, server)]).toEqual([['made-up-1', 2.5]]);
  expect(soFar).not.toHaveBeenCalled(); expect(server).not.toHaveBeenCalled();
});

it('takes a new fix only when it says more: surer, or somewhere else for certain', () => {
  const at = (metres: number, accuracyM: number) => ({ lat: 40.9 + metres / 111_195, lon: -74.05, accuracyM });
  expect(tellsMore(undefined, at(0, 500))).toBe(true); // any first fix shows a list
  expect(tellsMore(at(0, 150), at(120, 8))).toBe(true); // the exact fix after the rough first one
  expect(tellsMore(at(0, 8), at(120, 150))).toBe(false); // a rough one never takes the place of an exact one it could agree with
  expect(tellsMore(at(0, 8), at(400, 150))).toBe(true); // unless the phone has really moved
  expect(tellsMore(at(0, 12), at(4, 6))).toBe(false); // the same spot: nothing to measure again
  expect(tellsMore(at(0, 8), at(15, 8))).toBe(false);
  expect(tellsMore(at(0, 8), at(30, 8))).toBe(true);
  expect(SURE_M).toBeLessThanOrEqual(25); // a stall or two, not a parking lot
  // A surer fix on the same spot moves nothing, but the place is now as sure as it: a rougher one nearby can't take it.
  const kept = afterFix(at(0, 30), at(5, 8));
  expect(kept).toEqual(at(0, 8));
  expect(afterFix(kept, at(25, 20))).toBe(kept);
  expect(afterFix(at(0, 30), at(25, 20))).toEqual(at(25, 20));
});

it('keeps a place by its price while its drive is measured, and only a known drive can be too long', () => {
  const rows = [charger(1, { price: 0.1 }), charger(2, { price: 0.5 }), charger(3, { price: 0.4 })], drives = new Map([['made-up-2', 3], ['made-up-3', 16]]);
  const seen = (order: 'cheapest' | 'nearest') => listed(rows, drives, { miles: 10, order }, now, {}, {}, false, true).map(({ row, miles }) => [row.id.slice(8), miles]);
  expect(seen('cheapest')).toEqual([['1', undefined], ['2', 3]]);
  expect(seen('nearest')).toEqual([['2', 3], ['1', undefined]]);
});

describe('the road map the tab keeps open', () => {
  const pretend = () => ({ postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as ((e: MessageEvent) => void) | null, onerror: null as (() => void) | null, onmessageerror: null });
  const say = (worker: ReturnType<typeof pretend>, data: unknown) => worker.onmessage!({ data } as MessageEvent);
  beforeEach(() => vi.stubGlobal('location', { href: 'https://example.test/dale/' }));
  it('loads once, before any list is in, and answers list after list in miles', async () => {
    const worker = pretend(), make = vi.fn(() => worker as never), roads = openRoads(make);
    expect(worker.postMessage.mock.calls).toEqual([[{ type: 'load', url: expect.stringMatching(/\/data\/roads-wide\.dat\?v=/) }]]);
    const first = roads.miles(HACKENSACK, [HACKENSACK, HACKENSACK], signal), second = roads.miles(HACKENSACK, [HACKENSACK], signal);
    expect(worker.postMessage.mock.calls.slice(1).map(([{ type, id, opts }]) => [type, id, opts])).toEqual([['drive', 1, { reachM: 600, maxSeconds: 5400 }], ['drive', 2, { reachM: 600, maxSeconds: 5400 }]]);
    say(worker, { type: 'drive', id: 2, result: { state: 'outside' } });
    say(worker, { type: 'drive', id: 1, result: { state: 'ready', mapDate: '', drives: [{ seconds: 60, metres: 1609.344 }, undefined] } });
    expect(await first).toEqual([1, undefined]); expect(await second).toEqual([]);
    expect(make).toHaveBeenCalledTimes(1);
    roads.close();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
  it('gives nothing when the map fails, and asks for it again with the next list', async () => {
    const made: ReturnType<typeof pretend>[] = [], roads = openRoads(() => { made.push(pretend()); return made.at(-1) as never; });
    const first = roads.miles(HACKENSACK, [HACKENSACK], signal);
    say(made[0]!, { type: 'failed' });
    expect(await first).toEqual([]);
    void roads.miles(HACKENSACK, [HACKENSACK], signal);
    expect(made).toHaveLength(2);
    expect(made[1]!.postMessage).toHaveBeenCalledTimes(2);
    roads.close();
    expect(await openRoads(() => { throw new Error('no workers'); }).miles(HACKENSACK, [HACKENSACK], AbortSignal.timeout(10))).toEqual([]);
  });
  it('stops waiting after five seconds, or when the tab closes, and a late map still serves the next list', async () => {
    vi.useFakeTimers();
    try {
      const worker = pretend(), roads = openRoads(() => worker as never), stop = new AbortController();
      const slow = roads.miles(HACKENSACK, [HACKENSACK], signal);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await slow).toEqual([]);
      expect(worker.terminate).not.toHaveBeenCalled();
      const left = roads.miles(HACKENSACK, [HACKENSACK], stop.signal);
      stop.abort();
      expect(await left).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

const DAY = 86_400_000;
const kwh = (rate: number, more: Partial<Typed> = {}): Typed => ({ power: [{ rate, unit: 'kWh' }], ...more });
const mine = (patch: Partial<Charger>, typed: Typed, at = now, account = false) => costNow(charger(1, { seen: YESTERDAY, ...patch }), now, { ...typed, at }, account);
const says = ({ big, unit, lines }: ReturnType<typeof mine>) => [big + unit, ...lines.map(([, says]) => says)];

it('puts a price you saw first, with the list’s fees where you typed none', () => {
  const point = { price: 0.5, tags: ['$0.99 session fee'], extras: ['Plus $0.99 session fee', '$0.40/min idle fee'] };
  expect(mine(point, kwh(0.45))).toMatchObject({ updated: 'Updated Dec 28 (manual)', aged: false, rank: 0.45 + 0.99 / 40 });
  expect(says(mine(point, kwh(0.45)))).toEqual(['~$0.47/kWh', '$0.45/kWh', '$0.99', 'None listed', '$0.40/min idle fee']);
  expect(says(mine(point, kwh(0.4, { connect: 0 })))).toEqual(['$0.40/kWh', '$0.40/kWh', 'None', 'None listed', '$0.40/min idle fee']);
  expect(says(mine({ price: 0.5, perMin: 0.2 }, kwh(0.4)))).toEqual(['~$0.55/kWh', '$0.40/kWh', 'None listed', '$0.20/min']);
  expect(says(mine({ price: 0.5, perMin: 0.2 }, kwh(0.4, { session: [{ rate: 0, unit: 'min' }] })))).toEqual(['$0.40/kWh', '$0.40/kWh', 'None listed', 'None']);
  expect(says(mine({ price: null, perMin: 0.3 }, kwh(0.4)))[0]).toBe('$0.40/kWh'); // that was its price, not a fee
  expect(says(mine({ price: null, seen: '' }, kwh(0)))).toEqual(['Free', 'Free', 'None listed', 'None listed']);
  expect(costNow(charger(1, { price: null, perMin: 0 }), now)).toMatchObject({ big: 'Free', rank: 0 }); // listed by the minute, at nothing
  // Typing the electricity alone never hides that there may be a fee for time.
  expect(says(mine({ tags: ['Time fees possible'] }, kwh(0.4)))[3]).toBe('Not listed, may apply');
  expect(mine({ closed: true }, kwh(0.4)).rank).toBe(Infinity);
});

it('counts every unit: per kWh, per hour, per minute and flat', () => {
  const rank = (typed: Typed, patch: Partial<Charger> = {}) => mine(patch, typed).rank;
  expect(rank({ power: [{ rate: 12, unit: 'hour' }] })).toBeCloseTo(12 / 2 / 40);
  expect(rank({ power: [{ rate: 0.4, unit: 'min' }] })).toBeCloseTo(0.4 * 30 / 40);
  expect(rank({ power: [{ rate: 10, unit: 'flat' }], connect: 2 })).toBeCloseTo(12 / 40);
  expect(rank(kwh(0.3, { session: [{ rate: 0.1, unit: 'kWh' }] }))).toBeCloseTo(0.4);
  expect(rank(kwh(0, { session: [{ rate: 0.1, unit: 'min' }] }), { kw: 50 })).toBeCloseTo(0.1 * 48 / 40); // slower takes longer
  expect(says(mine({}, { power: [{ rate: 12, unit: 'hour' }], session: [{ rate: 3, unit: 'flat' }] }))).toEqual(['~$0.23/kWh', '$12.00/hour', 'None listed', '$3.00 flat']);
});

it('counts fees of a known amount in the big number, whatever kind of price it is', () => {
  const fee = { tags: ['$2.00 session fee'] }, short = (patch: Partial<Charger>) => card({ ...fee, ...patch })[0];
  expect(short({ price: 0.4 })).toBe('~$0.45/kWh');
  expect(short({ price: 0.6, low: 0.3 })).toBe('~$0.35–$0.65/kWh');
  expect(short({ price: 0.6, top: true })).toBe('Up to ~$0.65/kWh');
  expect(short({ price: 0.6, times: night, until: now + 1e9 })).toBe('~$0.35/kWh now');
  expect(short({ price: 0 })).toBe('~$0.05/kWh');
  // By the minute alone is a true price, so it stays. An amount nobody knows is never counted.
  expect(short({ price: null, perMin: 0.4 })).toBe('$0.40/min');
  expect(short({ price: 0.4, tags: ['Time fees possible', 'Idle fee'] })).toBe('$0.40/kWh');
  expect(short({ price: null })).toBe('Price not listed');
});

it('puts the cheapest first with the fees counted, whoever says them', () => {
  const rows = [charger(1, { price: 0.4, tags: ['$2.00 session fee'] }), charger(2, { price: 0.44 }), charger(3, { price: null, perMin: 0.5 }), charger(4, { price: null }), charger(5, { price: 0.3 })];
  const order = listed(rows, new Map(rows.map(row => [row.id, 1])), { miles: 10, order: 'cheapest' }, now, { 'made-up-5': { ...kwh(0.3, { session: [{ rate: 0.3, unit: 'min' }] }), at: now } });
  expect(order.map(({ row }) => row.id.at(-1))).toEqual(['3', '2', '1', '5', '4']);
});

it('marks a price you saw once it is old, and gives way to a newer one from the list', () => {
  const seen = (days: number) => new Date(now - days * DAY).toISOString(), old = now - 40 * DAY;
  expect(mine({ seen: seen(200) }, kwh(0.45), old)).toMatchObject({ big: '$0.45', updated: 'Updated Nov 18, 2026 (manual)', aged: true });
  expect(mine({ price: 0.5, seen: seen(2) }, kwh(0.45), old)).toMatchObject({ big: '$0.50', updated: 'Updated Dec 26', aged: false, rank: 0.5 });
  expect(mine({ price: 0.5, seen: seen(2) }, kwh(0.45), now - 29 * DAY).big).toBe('$0.45');
  expect(mine({ price: null, perMin: 0, seen: seen(2) }, kwh(0.45), old)).toMatchObject({ big: 'Free', updated: 'Updated Dec 26', aged: false, rank: 0 }); // free by the minute
  // Newer, but with no price: nothing to give way to.
  expect(mine({ price: null, seen: seen(2) }, kwh(0.45), old)).toMatchObject({ big: '$0.45', aged: true, rank: 0.45 });
});

it('leaves the order alone until the next list when a price is saved', () => {
  const rows = [charger(1, { price: 0.3 }), charger(2, { price: 0.5 })], drives = new Map(rows.map(row => [row.id, 1])), yours = { 'made-up-2': { ...kwh(0.1), at: now } };
  const order = (placed?: typeof yours | object) => listed(rows, drives, { miles: 10, order: 'cheapest' }, now, yours, placed as typeof yours).map(({ cost }) => cost.big);
  expect(order({})).toEqual(['$0.30', '$0.10']);
  expect(order()).toEqual(['$0.10', '$0.30']);
});

it('reads the ways a price gets typed, and nothing else', () => {
  expect(['0.45', '.45', ' $0.45 ', '0,45', '1', '0', '0.455', '5'].map(text => typedPrice(text))).toEqual([0.45, 0.45, 0.45, 0.45, 1, 0, 0.46, 5]);
  for (const bad of ['', ' ', '$', '45', '5.01', '-1', '1e-1', '0.4.5', 'free', '.']) expect(typedPrice(bad), bad).toBeUndefined();
  expect([typedPrice('20', 20), typedPrice('20.01', 20)]).toEqual([20, undefined]);
});

it('charges each part of the day its own price, and is free outside them all', () => {
  const at = (clock: string, typed: Typed, patch: Partial<Charger> = {}) => { const c = costNow(charger(1, patch), Date.parse(`2026-12-28T${clock}:00-05:00`), { ...typed, at: now }); return [c.big + c.unit, c.lines[0]![1], c.lines[2]![1]]; };
  const day: Typed = { power: [{ rate: 0.4, unit: 'kWh', hours: ['08:00', '20:30'] }] }, said = '$0.40/kWh, 8 AM to 8:30 PM; free other times';
  expect([at('08:00', day), at('20:29', day), at('20:30', day)].map(x => x.slice(0, 2))).toEqual([['$0.40/kWh', said], ['$0.40/kWh', said], ['Free', said]]);
  // Two that fill the day leave nothing free. One runs past midnight.
  const both: Typed = { power: [{ rate: 0.45, unit: 'kWh', hours: ['08:00', '20:00'] }, { rate: 8, unit: 'hour', hours: ['20:00', '08:00'] }] }, words = '$0.45/kWh, 8 AM to 8 PM; $8.00/hour, 8 PM to 8 AM';
  expect([at('12:00', both), at('23:00', both), at('07:59', both)].map(x => x.slice(0, 2))).toEqual([['$0.45/kWh', words], ['~$0.10/kWh', words], ['~$0.10/kWh', words]]);
  const night = kwh(0.4, { session: [{ rate: 0.1, unit: 'min', hours: ['22:00', '06:00'] }] }), fee = '$0.10/min, 10 PM to 6 AM; free other times';
  for (const t of ['22:00', '00:00', '05:59']) expect(at(t, night)).toEqual(['~$0.48/kWh', '$0.40/kWh', fee]);
  for (const t of ['06:00', '21:59']) expect(at(t, night)).toEqual(['$0.40/kWh', '$0.40/kWh', fee]);
});

it('counts ChargePoint’s smaller fee for a rider with an account, and none while charging is free', () => {
  const rank = (account: boolean, typed?: Typed, company = 'ChargePoint') => costNow(charger(1, { company, price: 0.5, tags: ['$0.99 session fee'] }), now, typed && { ...typed, at: now }, account).rank;
  expect([rank(false), rank(true), rank(true, undefined, 'Example Charge')]).toEqual([0.5 + 0.99 / 40, 0.5 + 0.49 / 40, 0.5 + 0.99 / 40]);
  expect(costNow(charger(1, { company: 'ChargePoint', price: 0.5, tags: ['$0.99 connection fee'] }), now, undefined, true).rank).toBe(0.5 + 0.49 / 40); // either name for it
  expect([rank(false, kwh(0.4)), rank(true, kwh(0.4)), rank(true, kwh(0.4, { connect: 0.99 }))]).toEqual([0.4 + 0.99 / 40, 0.4 + 0.49 / 40, 0.4 + 0.49 / 40]);
  expect([rank(false, kwh(0.4, { connect: 2, member: 1 })), rank(true, kwh(0.4, { connect: 2, member: 1 }))]).toEqual([0.4 + 2 / 40, 0.4 + 1 / 40]);
  const later: Typed = { power: [{ rate: 0.4, unit: 'kWh', hours: ['08:00', '20:00'] }] }; // it is 7 AM
  expect([rank(false, later), rank(false, { ...later, connect: 1 })]).toEqual([0, 1 / 40]);
});

it('reads the whole form, or names the box to look at again', () => {
  const row = (rate = '', unit: Row['unit'] = 'kWh', from = '', to = ''): Row => ({ rate, unit, from, to });
  const read = (text: Partial<FormText>) => readForm({ power: [row('.45')], session: [row('', 'min')], connect: '', member: '', ...text });
  expect(read({})).toEqual({ price: { power: [{ rate: 0.45, unit: 'kWh' }] } });
  expect(read({ power: [row('.45', 'kWh', '08:00', '20:00'), row('6', 'hour', '20:00', '08:00'), row()], session: [row('30', 'hour', '22:00', '06:00')], connect: '0', member: '0.49' })).toEqual({ price: {
    power: [{ rate: 0.45, unit: 'kWh', hours: ['08:00', '20:00'] }, { rate: 6, unit: 'hour', hours: ['20:00', '08:00'] }], session: [{ rate: 30, unit: 'hour', hours: ['22:00', '06:00'] }], connect: 0, member: 0.49 } });
  const asks = (text: Partial<FormText>) => { const said = read(text); return 'ask' in said ? said.ask : undefined; };
  expect(asks({ power: [row()] })).toBe('power-0-rate');
  expect(asks({ power: [row('45')] })).toBe('power-0-rate');
  expect(asks({ power: [row('45', 'hour')] })).toBeUndefined(); // $45 an hour is a real price
  expect(asks({ session: [row('', 'min', '08:00', '20:00')] })).toBe('session-0-rate');
  expect(asks({ power: [row('.4', 'kWh', '08:00')] })).toBe('power-0-to');
  expect(asks({ power: [row('.4', 'kWh', '', '08:00')] })).toBe('power-0-from');
  expect(asks({ power: [row('.4', 'kWh', '08:00', '08:00')] })).toBe('power-0-to');
  expect(asks({ power: [row('.4'), row('.3', 'kWh', '20:00', '08:00')] })).toBe('power-0-from');
  expect(asks({ power: [row('.4', 'kWh', '20:00', '08:00'), row('.3')] })).toBe('power-1-from');
  expect(asks({ power: [row('.4', 'kWh', '08:00', '20:00'), row('.3', 'kWh', '19:59', '07:00')] })).toBe('power-1-from');
  expect([asks({ connect: '21' }), asks({ member: 'x' })]).toEqual(['connect', 'member']);
});

function phone(store = new Map<string, string>()) {
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
  return store;
}
const noPhone = () => { const no = () => { throw new Error('private'); }; vi.stubGlobal('localStorage', { getItem: no, setItem: no, removeItem: no }); };
const reply = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status }));
const KEY = 'k'.repeat(43), CODE = 'c'.repeat(43);

it('sends a change with the key, never in the address, and tells apart why one didn’t save', async () => {
  const change = { key: KEY, id: 'a', price: kwh(0.4) }, good = { ...kwh(0.4), at: now }, fetched = reply(200, { ok: true, mine: good });
  expect(await sendChange('https://dale.test', change, fetched)).toEqual({ ok: true, mine: good });
  const [url, init] = fetched.mock.calls[0] as unknown as [URL, RequestInit];
  expect([String(url), init.method, init.body]).toEqual(['https://dale.test/v1/chargers/change', 'POST', JSON.stringify(change)]);
  expect(await sendChange('https://dale.test', change, reply(200, { ok: false, why: 'key' }))).toEqual({ ok: false, why: 'key' });
  expect(await sendChange('https://dale.test', change, reply(429, {}))).toEqual({ ok: false, why: 'busy' });
  for (const bad of [reply(503, {}), reply(200, 'x'), reply(200, { ok: false, why: 'who knows' }), vi.fn(async () => { throw new Error('offline'); })]) expect(await sendChange('https://dale.test', change, bad)).toEqual({ ok: false, why: 'failed' });
});

it('signs in with a secret that never leaves the phone before the code is back', async () => {
  const store = phone();
  expect(who()).toEqual({ as: 'ask' });
  const page = new URL((await signInPage())!), secret = [...store.values()][0]!;
  expect(page.origin + page.pathname).toBe('https://drive.jeffchristman.com/dale');
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))).toString('base64url');
  expect([...page.searchParams]).toEqual([['proof', hash]]);
  expect(page.href).not.toContain(secret);
  // From Dale's own address the way back leads there (D147).
  const own = new URL((await signInPage('https://dale.jeffchristman.com'))!);
  expect([...own.searchParams.keys(), own.searchParams.get('home')]).toEqual(['proof', 'home', 'own']);
  store.set('dale.charge.secret.v1', secret);
  const fetched = reply(200, { ok: true, key: KEY });
  expect(await finishSignIn('https://dale.test', CODE, fetched)).toBe(true);
  const [url, init] = fetched.mock.calls[0] as unknown as [URL, RequestInit];
  expect([String(url), init.body]).toEqual(['https://dale.test/v1/chargers/sign-in', JSON.stringify({ code: CODE, secret })]);
  expect(who()).toEqual({ as: 'member', key: KEY });
  expect([...store.values()]).toEqual([KEY]); // the secret is gone
  // The same way back again has no secret to go with it.
  expect(await finishSignIn('https://dale.test', CODE, fetched)).toBe(false);
  expect(fetched).toHaveBeenCalledTimes(1);
  const out = reply(200, { ok: true });
  await signOut('https://dale.test', KEY, out);
  expect((out.mock.calls[0] as unknown as [URL, RequestInit])[1].body).toBe(JSON.stringify({ key: KEY }));
  expect([who(), store.size]).toEqual([{ as: 'ask' }, 0]);
});

it('says when a sign-in didn’t work, and remembers a guest', async () => {
  phone();
  for (const bad of [reply(200, { ok: false }), reply(503, {}), reply(200, { ok: true, key: 'x' }), vi.fn(async () => { throw new Error('offline'); })]) {
    await signInPage();
    expect(await finishSignIn('https://dale.test', CODE, bad)).toBe(false);
    expect(who()).toEqual({ as: 'ask' });
  }
  beGuest();
  expect(who()).toEqual({ as: 'guest' });
  forgetKey();
  expect(who()).toEqual({ as: 'ask' });
  noPhone(); // it can't keep the secret, so there is nowhere to go
  expect(await signInPage()).toBeUndefined();
  expect(who()).toEqual({ as: 'ask' });
});

it('takes the code out of the address at once, and gives it a single time', () => {
  const replaceState = vi.fn(), at = (hash: string) => { vi.stubGlobal('location', { hash, pathname: '/dale/', search: '?live=1' }); vi.stubGlobal('history', { state: { dale: 0 }, replaceState }); };
  at('#top');
  expect([backFromSignIn(), takeCode(), replaceState.mock.calls.length]).toEqual([false, undefined, 0]);
  at(`#charge-code=${CODE}`);
  expect(backFromSignIn()).toBe(true);
  expect(replaceState.mock.calls).toEqual([[{ dale: 0 }, '', '/dale/?live=1']]);
  expect([takeCode(), takeCode()]).toEqual([CODE, undefined]);
});

it('finds what the phone kept to itself before, in the new shape, and lets go of each once shared', () => {
  const good = { price: 0.45, per: 'kWh' as const, session: 0.99, min: 0.1, at: now }, prices = 'dale.charge.seen.v1', off = 'dale.charge.off.v1';
  const store = phone(new Map([[prices, JSON.stringify({ a: good, b: { ...good, price: '0.3' }, c: null })], [off, JSON.stringify({ d: 'Example Charge', e: '', f: 5 })]]));
  const a = { id: 'a', price: kwh(0.45, { session: [{ rate: 0.1, unit: 'min' }], connect: 0.99 }), at: now };
  expect(leftovers()).toEqual([a, { id: 'd', off: true }]);
  dropLeftover(a);
  expect(leftovers()).toEqual([{ id: 'd', off: true }]);
  dropLeftover({ id: 'd', off: true });
  expect(leftovers()).toEqual([]);
  for (const damaged of ['{', 'null', '5']) { store.set(prices, damaged); expect(leftovers()).toEqual([]); }
});
