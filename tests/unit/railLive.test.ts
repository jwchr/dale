import { describe, expect, it, vi } from 'vitest';
import { normalizeRailBoard, parseRailTime, railText, RailBoards, RAIL_BOARD_MS, RAIL_MINTS_PER_DAY, RAIL_PAUSE_MS } from '../../worker/rail';
import { createRouter } from '../../worker/service';
import { parseDataset } from '../../src/domain/dataset';
import raw from '../../public/data/corridor.json';

// Synthetic rows only: shaped like the production RailData schema, no recorded agency responses.
const row = (over: Record<string, unknown> = {}) => ({
  SCHED_DEP_DATE: '18-Nov-2026 09:15:00 PM', DESTINATION: 'Hoboken', TRACK: ' ', LINE: 'Pascack Valley Line', TRAIN_ID: '1620',
  STATUS: ' ', SEC_LATE: '120', LAST_MODIFIED: '18-Nov-2026 09:10:30 PM', LINECODE: 'PV', GPSLATITUDE: '40.9', GPSLONGITUDE: '-74.0',
  CAPACITY: [{ VEHICLE_NO: '1' }], STOPS: null, ...over,
});
const board = (items: unknown, code = 'EX', name = 'Essex Street') => ({ STATION_2CHAR: code, STATIONNAME: name, STATIONMSGS: [], ITEMS: items });

describe('parseRailTime', () => {
  it('reads New York wall time, before and after the clock change', () => {
    expect(new Date(parseRailTime('18-Nov-2026 09:15:00 PM')!).toISOString()).toBe('2026-11-19T02:15:00.000Z');
    expect(new Date(parseRailTime('01-Jul-2026 12:05:09 AM')!).toISOString()).toBe('2026-07-01T04:05:09.000Z');
    expect(new Date(parseRailTime('01-Jul-2026 12:00:00 PM')!).toISOString()).toBe('2026-07-01T16:00:00.000Z');
  });
  it('never guesses a time skipped in spring or repeated in fall', () => {
    expect(parseRailTime('08-Mar-2026 02:30:00 AM')).toBeUndefined();
    expect(parseRailTime('01-Nov-2026 01:30:00 AM')).toBeUndefined();
    expect(new Date(parseRailTime('01-Nov-2026 12:30:00 AM')!).toISOString()).toBe('2026-11-01T04:30:00.000Z');
    expect(new Date(parseRailTime('01-Nov-2026 02:30:00 AM')!).toISOString()).toBe('2026-11-01T07:30:00.000Z');
    expect(new Date(parseRailTime('08-Mar-2026 03:30:00 AM')!).toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });
  it('rejects anything that is not exactly the documented shape and a real date', () => {
    for (const bad of [undefined, 1, '', '2026-11-18 21:15', '31-Feb-2026 01:00:00 AM', '18-Foo-2026 01:00:00 AM', '18-Nov-2026 13:00:00 PM', '18-Nov-2026 00:10:00 AM', '18-Nov-2026 09:60:00 PM'])
      expect(parseRailTime(bad)).toBeUndefined();
  });
});

describe('railText', () => {
  it('decodes entities, strips tags and control characters, and bounds length', () => {
    // NJ Transit sends the airplane without the closing semicolon (seen live Nov 20, 2026, #242).
    expect(railText('LONG BRANCH -SEC &#9992')).toBe('LONG BRANCH -SEC ✈');
    expect(railText('Newark Airport &#x2708 x')).toBe('Newark Airport ✈ x');
    // Every digit is read before the code point is checked (CodeRabbit, #243).
    expect(railText('Newark Airport &#x00002708;')).toBe('Newark Airport ✈');
    expect(railText('Newark Airport &#0000009992')).toBe('Newark Airport ✈');
    expect(railText('A &#99999999999 B')).toBe('A B');
    expect(railText('Newark Airport &#9992;')).toBe('Newark Airport ✈');
    expect(railText('  <b>New&nbsp;York</b>\u0007 ')).toBe('New York');
    expect(railText(' ')).toBeNull();
    expect(railText('x'.repeat(65))).toBeNull();
    expect(railText(5)).toBeNull();
    expect(railText('<'.repeat(100_000))).toBeNull();
    expect(railText(' '.repeat(511) + 'NY')).toBeNull();
    expect(railText(' '.repeat(510) + 'NY')).toBe('NY');
  });
});

describe('passenger counts on a station board', () => {
  const AT = Date.parse('2026-11-19T02:12:00Z');
  const car = (position: number, percent: number, riders: number) => ({ CAR_NO: `made-up-${position}`, CAR_POSITION: String(position), CUR_PERCENTAGE: String(percent), CUR_PASSENGER_COUNT: String(riders) });
  // Sections arrive in any order; the cars are numbered from the front.
  const sections = [{ SECTION_POSITION: 'Back', CARS: [car(3, 71, 80)] }, { SECTION_POSITION: 'Front', CARS: [car(1, 10, 12)] }, { SECTION_POSITION: 'Middle', CARS: [car(2, 40, 48)] }];
  const count = (over: Record<string, unknown> = {}) => ({ VEHICLE_NO: '1620', LATITUDE: '40.9', LONGITUDE: '-74.0', CREATED_TIME: '18-Nov-2026 09:08:00 PM',
    CUR_PERCENTAGE: '41', CUR_CAPACITY: 'made-up', CUR_PASSENGER_COUNT: '140', SECTIONS: sections, ...over });
  const load = (capacity: unknown, over: Record<string, unknown> = {}) => normalizeRailBoard(board([row({ CAPACITY: capacity, ...over })]), 'EX', AT).departures[0]!.load;
  const at = Date.parse('2026-11-19T02:08:00Z');
  it('keeps percent full, the count time and each car from the front', () => {
    expect(load([count()])).toEqual({ percent: 41, at, cars: [10, 40, 71] });
    expect(JSON.stringify(normalizeRailBoard(board([row({ CAPACITY: [count()] })]), 'EX', AT))).not.toMatch(/140|made-up|40\.9|VEHICLE|CAR_NO/);
  });
  it('never shows the count of another train', () => {
    expect(load([count({ VEHICLE_NO: '1622' })])).toBeUndefined();
    expect(load([count(), count({ VEHICLE_NO: '1622' })])).toBeUndefined();
  });
  it('shows nothing without a count, a time or a sound percent', () => {
    for (const none of [null, undefined, [], 'x', [null], [count({ CUR_PERCENTAGE: ' ' })], [count({ CUR_PERCENTAGE: '900' })], [count({ CREATED_TIME: '' })], [count({ CREATED_TIME: '18-Nov-2026 09:30:00 PM' })]])
      expect(load(none)).toBeUndefined();
  });
  it('leaves the cars out when one is missing, repeated, unreadable or does not add up', () => {
    const whole = { percent: 41, at };
    expect(load([count({ SECTIONS: sections.slice(0, 2) })])).toEqual(whole);
    expect(load([count({ SECTIONS: [...sections, sections[0]] })])).toEqual(whole);
    expect(load([count({ CUR_PASSENGER_COUNT: '139' })])).toEqual(whole);
    expect(load([count({ SECTIONS: [sections[1], sections[2], { SECTION_POSITION: 'Back', CARS: [{ ...car(3, 71, 80), CUR_PERCENTAGE: '?' }] }] })])).toEqual(whole);
    expect(load([count({ SECTIONS: null })])).toEqual(whole);
  });
});

describe('normalizeRailBoard', () => {
  it('accepts the short station name echo and keeps only display fields', () => {
    const out = normalizeRailBoard(board([row()], 'NY', 'New York'), 'NY', 1000);
    expect(out).toEqual({ v: 1, source: 'NJ Transit RailData', station: 'NY', state: 'ok', receivedAt: 1000, skippedRows: 0, departures: [{
      trainId: '1620', line: 'Pascack Valley Line', lineCode: 'PV', destination: 'Hoboken', scheduledAt: Date.parse('2026-11-19T02:15:00Z'),
      track: null, status: null, secondsLate: 120, updatedAt: Date.parse('2026-11-19T02:10:30Z') }] });
    expect(JSON.stringify(out)).not.toMatch(/40\.9|VEHICLE|GPS/);
  });
  it('treats null ITEMS as no trains, and refuses a wrong station or a missing list', () => {
    expect(normalizeRailBoard(board(null), 'EX', 1).departures).toEqual([]);
    expect(() => normalizeRailBoard(board([]), 'AS', 1)).toThrow('unexpected-schema');
    expect(() => normalizeRailBoard({ STATION_2CHAR: 'EX' }, 'EX', 1)).toThrow('unexpected-schema');
    expect(() => normalizeRailBoard(board({}), 'EX', 1)).toThrow('unexpected-schema');
    expect(() => normalizeRailBoard([], 'EX', 1)).toThrow('unexpected-schema');
  });
  it('drops and counts rows without a train number or a parseable time, and sorts by time', () => {
    const out = normalizeRailBoard(board([row({ TRAIN_ID: '1622', SCHED_DEP_DATE: '18-Nov-2026 10:15:00 PM', SEC_LATE: 'late', TRACK: '3', STATUS: 'BOARDING ' }),
      row(), row({ TRAIN_ID: 1624 }), row({ SCHED_DEP_DATE: 'soon' }), 'junk', row({ TRAIN_ID: 'bad id!' })]), 'EX', 1);
    expect(out.skippedRows).toBe(4);
    expect(out.departures.map((d) => [d.trainId, d.track, d.status, d.secondsLate])).toEqual([['1620', null, null, 120], ['1622', '3', 'BOARDING', null]]);
  });
  it('shows Secaucus lower-level tracks as signed, only at TS', () => {
    const rows = [row({ TRACK: '4' }), row({ TRAIN_ID: '1622', TRACK: '2' })];
    expect(normalizeRailBoard(board(rows, 'TS'), 'TS', 1).departures.map((d) => d.track)).toEqual(['E', 'F']);
    expect(normalizeRailBoard(board(rows, 'SE'), 'SE', 1).departures.map((d) => d.track)).toEqual(['4', '2']);
    expect(normalizeRailBoard(board([row({ TRACK: 'valueOf' })], 'TS'), 'TS', 1).departures[0]!.track).toBe('valueOf');
  });
  it('refuses a board whose rows were all unreadable, rather than showing no trains', () => {
    expect(() => normalizeRailBoard(board([row({ SCHED_DEP_DATE: 'soon' }), 'junk']), 'EX', 1)).toThrow('unexpected-schema');
  });
  it('treats a fullscreen station message with no rows as a service message, not an empty board', () => {
    const msg = { MSG_TYPE: 'fullscreen', MSG_TEXT: 'secret alert text' };
    expect(() => normalizeRailBoard({ ...board([]), STATIONMSGS: [msg] }, 'EX', 1)).toThrow('service-message');
    expect(normalizeRailBoard({ ...board([row()]), STATIONMSGS: [msg] }, 'EX', 1).departures).toHaveLength(1);
    expect(normalizeRailBoard({ ...board([]), STATIONMSGS: [{ MSG_TYPE: 'banner' }] }, 'EX', 1).departures).toEqual([]);
  });
  it('reads at most 40 rows', () => {
    const out = normalizeRailBoard(board(Array.from({ length: 45 }, (_, i) => row({ TRAIN_ID: String(i) }))), 'EX', 1);
    expect([out.departures.length, out.skippedRows]).toEqual([40, 5]);
  });
});

function harness(respond: (method: string, fields: FormData) => Response | Promise<Response>) {
  let now = Date.parse('2026-11-18T22:00:00Z');
  const store = new Map<string, unknown>(), calls: string[] = [];
  const storage = { get: async <T,>(k: string) => structuredClone(store.get(k)) as T | undefined, put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); } };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = url.split('/').pop()!; calls.push(method);
    expect(url.startsWith('https://raildata.njtransit.com/api/TrainData/')).toBe(true);
    return respond(method, init.body as FormData);
  }) as unknown as typeof fetch;
  const env = { NJT_API_USERNAME: 'user', NJT_API_PASSWORD: 'pass' };
  const make = () => new RailBoards(storage, env, fetchImpl, () => now);
  return { make, calls, store, advance: (ms: number) => { now += ms; } };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const tokenOk = (n = 1) => json({ Authenticated: 'True', UserToken: `tok-${n}` });

describe('RailBoards', () => {
  it('reuses one token and asks NJ Transit at most once a minute per station', async () => {
    const h = harness((m, f) => m === 'getToken' ? tokenOk() : json(board([row()], String(f.get('station')))));
    const rail = h.make();
    const [a, b] = await Promise.all([rail.board('EX'), rail.board('EX')]);
    expect(a).toBe(b);
    expect(a.state).toBe('ok');
    await rail.board('EX');
    expect(h.calls).toEqual(['getToken', 'getTrainSchedule19Rec']);
    await rail.board('AS');
    h.advance(RAIL_BOARD_MS);
    await rail.board('EX');
    expect(h.calls).toEqual(['getToken', 'getTrainSchedule19Rec', 'getTrainSchedule19Rec', 'getTrainSchedule19Rec']);
    expect(JSON.stringify(await rail.board('EX'))).not.toContain('tok-');
    // A restarted object reuses the stored token instead of asking for another.
    const again = h.make(); h.advance(RAIL_BOARD_MS);
    await again.board('EX');
    expect(h.calls.filter((c) => c === 'getToken')).toHaveLength(1);
  });

  it('sends the station and its line filter', async () => {
    const seen: string[] = [];
    const h = harness((m, f) => { if (m !== 'getToken') seen.push(`${f.get('token')}:${f.get('station')}:${f.get('line')}`); return m === 'getToken' ? tokenOk() : json(board([], String(f.get('station')))); });
    const rail = h.make();
    await rail.board('AS'); await rail.board('NY');
    expect(seen).toEqual(['tok-1:AS:PV', 'tok-1:NY:']);
  });

  it('counts a token request before sending it and never exceeds the daily allowance or the hourly gap', async () => {
    let minted = 0, countedBeforeSend: number[] = [];
    const h = harness((m) => { if (m === 'getToken') { countedBeforeSend.push((h.store.get('rail-v1') as { mints: number[] }).mints.length); minted++; return tokenOk(minted); } return json({}, 401); });
    const rail = h.make();
    const first = await rail.board('EX');
    expect(first).toMatchObject({ state: 'unavailable', reason: 'access-denied', departures: [], receivedAt: null });
    // The request was counted in storage before it was sent.
    expect(countedBeforeSend).toEqual([1]);
    h.advance(RAIL_BOARD_MS);
    // Within the hour a refused token is dropped but not replaced.
    expect(await rail.board('EX')).toMatchObject({ reason: 'token-limit' });
    for (let i = 0; i < 6; i++) { h.advance(3600_000); await rail.board('EX'); }
    expect(minted).toBe(RAIL_MINTS_PER_DAY);
    expect((await rail.health()).tokenRequests24h).toBe(RAIL_MINTS_PER_DAY);
    h.advance(24 * 3600_000);
    await rail.board('EX');
    expect(minted).toBe(RAIL_MINTS_PER_DAY + 1);
  });

  it('replaces a refused token once when the allowance allows, and keeps a failed answer for the minute', async () => {
    let tokens = 0, refuse = false, down = false;
    const h = harness((m, f) => {
      if (m === 'getToken') return tokenOk(++tokens);
      if (down) return json({}, 503);
      if (refuse && f.get('token') === 'tok-1') return json({}, 403);
      return json(board([row()], String(f.get('station'))));
    });
    const rail = h.make();
    expect((await rail.board('EX')).state).toBe('ok');
    // A refused token costs that minute: one schedule request, the token dropped, no second request.
    refuse = true; h.advance(2 * 3600_000);
    const before = h.calls.length;
    expect(await rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'access-denied' });
    expect(h.calls.slice(before)).toEqual(['getTrainSchedule19Rec']);
    expect((h.store.get('rail-v1') as { token?: unknown }).token).toBeUndefined();
    h.advance(RAIL_BOARD_MS);
    expect((await rail.board('EX')).state).toBe('ok');
    expect(tokens).toBe(2);
    h.advance(RAIL_BOARD_MS); down = true;
    const retained = await rail.board('EX');
    expect(retained).toMatchObject({ state: 'ok', lastError: 'http-error' });
    const cached = h.calls.length; down = false;
    expect(await rail.board('EX')).toBe(retained);
    expect(h.calls.length).toBe(cached);
  });

  function outage() {
    let down = false;
    const h = harness((method, fields) => method === 'getToken' ? tokenOk() : down
      ? json({}, 503) : json(board([row()], String(fields.get('station')))));
    const rail = h.make();
    return { ...h, rail, setDown: (value: boolean) => { down = value; } };
  }

  it('keeps the same departures and receipt time for the affected station after a failed refresh', async () => {
    const h = outage(), good = await h.rail.board('EX');
    h.advance(61_000); h.setDown(true);
    expect(await h.rail.board('EX')).toEqual({ ...good, lastError: 'http-error' });
    expect(await h.rail.board('AS')).toMatchObject({ state: 'unavailable', reason: 'http-error', departures: [] });
  });

  it('stops serving the last good board at ten minutes, even inside the failure cache window', async () => {
    const h = outage(), good = await h.rail.board('EX');
    h.advance(599_000); h.setDown(true);
    expect(await h.rail.board('EX')).toEqual({ ...good, lastError: 'http-error' });
    const calls = h.calls.length;
    h.advance(2_000);
    expect(await h.rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'http-error', receivedAt: null, departures: [] });
    expect(h.calls).toHaveLength(calls);
    h.advance(60_000);
    expect(await h.rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'http-error', receivedAt: null, departures: [] });
    expect(h.calls).toHaveLength(calls + 1);
  });

  it('does not keep the old board under a fullscreen station message', async () => {
    let message = false;
    const h = harness((method, fields) => method === 'getToken' ? tokenOk() : json(message
      ? { ...board([], String(fields.get('station'))), STATIONMSGS: [{ MSG_TYPE: 'fullscreen', MSG_TEXT: 'synthetic' }] }
      : board([row()], String(fields.get('station')))));
    const rail = h.make();
    await rail.board('EX');
    h.advance(61_000); message = true;
    expect(await rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'service-message', departures: [] });
  });

  it('does not bring back the board from before a station message after a later failed call (Neon, #486)', async () => {
    let answer: 'board' | 'message' | 'down' = 'board';
    const h = harness((method, fields) => method === 'getToken' ? tokenOk() : answer === 'down' ? json({}, 503) : json(answer === 'message'
      ? { ...board([], String(fields.get('station'))), STATIONMSGS: [{ MSG_TYPE: 'fullscreen', MSG_TEXT: 'synthetic' }] }
      : board([row()], String(fields.get('station')))));
    const rail = h.make();
    await rail.board('EX');
    h.advance(61_000); answer = 'message';
    await rail.board('EX');
    h.advance(61_000); answer = 'down';
    expect(await rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'http-error', departures: [] });
  });

  it('replaces the retained board and clears the error after recovery', async () => {
    const h = outage(), good = await h.rail.board('EX');
    h.advance(61_000); h.setDown(true);
    expect(await h.rail.board('EX')).toHaveProperty('lastError', 'http-error');
    h.advance(60_000); h.setDown(false);
    const recovered = await h.rail.board('EX');
    expect(recovered).toEqual({ ...good, receivedAt: good.receivedAt! + 121_000 });
  });

  it('makes one refresh request across two reads within a minute of a failure', async () => {
    const h = outage();
    await h.rail.board('EX');
    h.advance(61_000); h.setDown(true);
    const before = h.calls.length, retained = await h.rail.board('EX');
    expect(retained).toHaveProperty('lastError', 'http-error');
    h.advance(59_000);
    expect(await h.rail.board('EX')).toBe(retained);
    expect(h.calls.slice(before)).toEqual(['getTrainSchedule19Rec']);
  });

  it('reports agency errors by safe code only', async () => {
    const cases: [Response, string][] = [[json({ errorMessage: 'Daily usage limit reached for user x' }), 'rate-limited'], [json({ errorMessage: 'secret detail' }), 'api-error'],
      [new Response('<html>', { status: 200 }), 'unexpected-response'], [json({}, 500), 'http-error'], [json({}, 429), 'rate-limited'], [json(board([], 'AS')), 'unexpected-schema']];
    for (const [response, reason] of cases) {
      const h = harness((m) => m === 'getToken' ? tokenOk() : response.clone());
      const out = await h.make().board('EX');
      expect(out).toMatchObject({ state: 'unavailable', reason });
      expect(JSON.stringify(out)).not.toMatch(/secret|user x|html/);
    }
    for (const status of [200, 500]) {
      const h = harness((m) => m === 'getToken' ? tokenOk() : json({ errorMessage: 'Invalid token.' }, status));
      expect(await h.make().board('EX')).toMatchObject({ reason: 'access-denied' });
      expect((h.store.get('rail-v1') as { token?: unknown }).token).toBeUndefined();
    }
    const broken = new ReadableStream({ pull(c) { c.error(new Error('cut')); } });
    const cut = harness((m) => m === 'getToken' ? tokenOk() : new Response(broken, { status: 401 }));
    expect(await cut.make().board('EX')).toMatchObject({ reason: 'access-denied' });
    expect((cut.store.get('rail-v1') as { token?: unknown }).token).toBeUndefined();
    const denied = harness((m) => m === 'getToken' ? json({ Authenticated: 'False' }) : json({}));
    expect(await denied.make().board('EX')).toMatchObject({ reason: 'access-denied' });
  });

  it('pauses every station after a rate limit, keeps the token, and survives a restart', async () => {
    let limited = false;
    const h = harness((m, f) => m === 'getToken' ? tokenOk() : limited ? json({ errorMessage: 'Daily usage limit reached' }) : json(board([row()], String(f.get('station')))));
    const rail = h.make();
    const good = await rail.board('AS');
    limited = true;
    expect(await rail.board('EX')).toMatchObject({ state: 'unavailable', reason: 'rate-limited' });
    const after = h.calls.length;
    h.advance(RAIL_BOARD_MS);
    expect(await rail.board('AS')).toEqual({ ...good, lastError: 'rate-limited' });
    await rail.board('EX'); await rail.board('NY');
    await h.make().board('SE');
    expect(h.calls.length).toBe(after);
    expect((h.store.get('rail-v1') as { token?: unknown }).token).toBeDefined();
    limited = false; h.advance(RAIL_PAUSE_MS);
    expect((await rail.board('EX')).state).toBe('ok');
    expect(h.calls.filter((c) => c === 'getToken')).toHaveLength(1);
  });

  it('loads saved state once when the first requests arrive together', async () => {
    let tokens = 0, reads = 0;
    const store = new Map<string, unknown>();
    const slow = { get: async <T,>(k: string) => { reads++; await new Promise((r) => setTimeout(r, 5)); return structuredClone(store.get(k)) as T | undefined; }, put: async (k: string, v: unknown) => { store.set(k, structuredClone(v)); } };
    const fetchImpl = (async (url: string, init: RequestInit) => { const method = url.split('/').pop()!; return method === 'getToken' ? tokenOk(++tokens) : json(board([row()], String((init.body as FormData).get('station')))); }) as unknown as typeof fetch;
    const rail = new RailBoards(slow, { NJT_API_USERNAME: 'user', NJT_API_PASSWORD: 'pass' }, fetchImpl, () => Date.parse('2026-11-18T22:00:00Z'));
    const out = await Promise.all([rail.board('EX'), rail.board('AS'), rail.health()]);
    expect(reads).toBe(1);
    expect(tokens).toBe(1);
    expect(out.slice(0, 2).map((b) => (b as { state: string }).state)).toEqual(['ok', 'ok']);
    expect((store.get('rail-v1') as { mints: number[] }).mints).toHaveLength(1);
  });

  it('refuses unknown stations and needs credentials', async () => {
    const h = harness(() => tokenOk());
    await expect(h.make().board('toString')).rejects.toThrow();
    const none = new RailBoards({ get: async () => undefined, put: async () => {} }, { NJT_API_USERNAME: '', NJT_API_PASSWORD: '' }, (() => { throw new Error('no'); }) as unknown as typeof fetch);
    expect(await none.board('EX')).toMatchObject({ reason: 'configuration-missing' });
  });
});

describe('/v1/rail route', () => {
  const router = createRouter(parseDataset(raw));
  const forwarded: string[] = [];
  const env = { FEED: { idFromName: () => 'id', get: () => ({ fetch: async (r: Request) => { forwarded.push(r.url); return new Response('{"v":1}'); } }) } };
  const get = (q: string) => router.fetch(new Request(`https://w.example/v1/rail${q}`), env as never);
  it('forwards only a known station with no other parameters', async () => {
    expect((await get('?station=EX')).status).toBe(200);
    for (const q of ['', '?station=XX', '?station=toString', '?station=EX&x=1', '?station=EX&station=AS']) expect((await get(q)).status).toBe(400);
    expect(forwarded).toEqual(['https://w.example/v1/rail?station=EX']);
  });

  it('says when it answered the saved-data page, so a wrong phone clock never colors the saving light', async () => {
    const env = { FEED: { idFromName: () => 'id', get: () => ({ fetch: async () => Response.json({ v: 1 }) }) } };
    const before = Date.now();
    const response = await router.fetch(new Request('https://w.example/v1/collection'), env as never);
    expect(Number(response.headers.get('x-dale-answered-at'))).toBeGreaterThanOrEqual(before);
    expect(response.headers.get('access-control-expose-headers')).toBe('x-dale-answered-at');
  });

  it('exposes when the response was sent independently of when the cached board was received', async () => {
    const answeredAt = Date.parse('2026-11-19T02:11:00Z');
    const board = { v: 1, state: 'ok', receivedAt: answeredAt - 20_000, departures: [] };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(answeredAt);
    try {
      const env = { FEED: { idFromName: () => 'id', get: () => ({ fetch: async () => Response.json(board) }) } };
      const response = await router.fetch(new Request('https://w.example/v1/rail?station=EX', {
        headers: { origin: 'https://jwchr.github.io' },
      }), env as never);
      expect(await response.json()).toEqual(board);
      expect(response.headers.get('x-dale-answered-at')).toBe(String(answeredAt));
      expect(response.headers.get('access-control-expose-headers')).toBe('x-dale-answered-at');
    } finally {
      clock.mockRestore();
    }
  });
});
