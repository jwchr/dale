import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { createEarlierDomain, parseEarlierAnswer, parseEarlierQuery, type EarlierQuery, type EarlierState } from '../../src/domain/earlierBuses';
import type { Trip } from '../../src/domain/types';
import { EarlierBuses, EARLIER_MAX_BYTES, EARLIER_MAX_TRIPS } from '../../worker/earlier-buses';
import { HistoryJournal, historyContextKey, type HistoryStorage } from '../../worker/history-journal';
import { createFeedClass, createRouter } from '../../worker/service';
import { liveDataset as ds, NOW } from '../helpers/liveBus';
import type { NormalizedFeed } from '../../worker/normalize';

const now = Date.parse('2026-11-04T13:00:00Z');
const at = (clock: string) => Date.parse(`2026-11-04T${clock}:00-05:00`);
const query: EarlierQuery = { route: '165', stop: '1', direction: 0 };
const fresh = (): EarlierState => ({ v: 1, context: 'ctx', checkpoint: now - 1, coverageStart: at('06:00'), through: now, gap: false, trips: {} });
const sample = (index: number, clock: string, id = 'T1@20261104') => ({ observation: { tripInstanceId: id, vehicleId: 'PRIVATE-VEHICLE', lat: 40.12345,
  lon: -74.54321, observedAt: at(clock), stopCall: { status: 'stopped_at', stopIndex: index, stopId: ds.patterns.find(p => p.id === ds.trips.find(t => t.id === id.split('@')[0])!.patternId)!.stopIds[index] } } });
const prediction = (clock = '07:46') => ({ tripInstanceId: 'T1@20261104', observedAt: at('07:10'), predictions: [
  { stopIndex: 2, at: at(clock), observedAt: at('07:10'), kind: 'arrival' as const }] });
const dbs: DatabaseSync[] = [];
afterEach(() => dbs.splice(0).forEach(db => db.close()));
function harness(data = ds, contextKey = 'ctx') {
  const db = new DatabaseSync(':memory:'); dbs.push(db); let failOn = '', size = 4096;
  const storage: HistoryStorage = {
    sql: { get databaseSize() { return size; }, exec(q, ...b) {
      if (failOn && q.startsWith(failOn)) throw Error('synthetic crash');
      const rows = db.prepare(q).all(...b) as Record<string, unknown>[];
      return { toArray: () => rows };
    } },
    transactionSync<T>(cb: () => T): T { db.exec('BEGIN'); try { const out = cb(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } },
  };
  new HistoryJournal(storage, data, contextKey);
  const refusals: unknown[] = [];
  const projection = new EarlierBuses(storage, data, contextKey, event => refusals.push(event));
  const insert = (attempt: number, records: unknown[], context = contextKey, extra = {}) => {
    const text = JSON.stringify({ records, ...extra });
    db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)')
      .run(attempt, attempt, ds.meta.feedVersion, context, text.length, text);
  };
  const parts = () => db.prepare('SELECT body FROM dale_earlier_buses_parts ORDER BY part').all().map(row => String(row.body));
  const body = () => parts().join('');
  return { db, storage, projection, refusals, insert, parts, body, saved: () => JSON.parse(body()) as EarlierState,
    databaseSize: (n: number) => { size = n; },
    crash: (enabled: boolean, statement = 'INSERT INTO dale_earlier_buses_parts') => { failOn = enabled ? statement : ''; } };
}

/** Trips spread from 7 a.m. to 9 p.m., or all ending together at `endsAt` seconds, for tests that report them all at once. */
function longRuns(stopCount: number, tripCount = 3400, endsAt?: number) {
  const data = structuredClone(ds), original = data.trips.find(t => t.id === 'T1')!;
  const pattern = data.patterns.find(p => p.id === original.patternId)!;
  const start = data.stops.find(s => s.id === '1')!, terminal = data.stops.find(s => s.id === '3')!;
  const stops = [start, ...Array.from({ length: stopCount - 1 }, (_, i) => ({
    ...(i === stopCount - 2 ? terminal : start), id: `SYN-STOP-${i}`, lat: start.lat! + (i + 1) * 0.001, lon: start.lon!,
  }))];
  data.stops.push(...stops.slice(1));
  data.patterns.push({ ...pattern, id: 'SYN-PATTERN', stopIds: stops.map(s => s.id) });
  const trips = Array.from({ length: tripCount }, (_, i) => {
    const startSeconds = endsAt === undefined ? 7 * 3600 + Math.floor(14 * 3600 * i / (tripCount - 1)) : endsAt - (stopCount - 1) * 30;
    const times = stops.map((_, index) => startSeconds + index * 30);
    return { ...original, patternId: 'SYN-PATTERN', id: `SYN-TRIP-${i}`, times, arrivals: times, estimated: [] };
  });
  data.trips.push(...trips);
  // Three minutes between fixes brackets up to 48 stops without exceeding the GPS speed limit.
  const fixStops = stops.filter((_, i) => i % 48 === 0 || i === stops.length - 1);
  const fixes = (runs: Trip[], date: string, endAt: (trip: Trip) => number) => runs.flatMap(trip => {
    const end = endAt(trip);
    return fixStops.map(({ lat, lon }, i) => ({ observation: {
      tripInstanceId: `${trip.id}@${date}`, observedAt: end - (fixStops.length - 1 - i) * 180_000, lat, lon,
    } }));
  });
  return { data, trips, fixes };
}

it('reports earliest official GPS sample and latest prediction separately; replay is idempotent and private', () => {
  const domain = createEarlierDomain(ds), state = fresh();
  const batch = { records: [sample(0, '07:03'), sample(0, '07:04'), sample(1, '07:23')], tripChanges: [prediction()] };
  domain.fold(state, batch, now); domain.fold(state, batch, now);
  let answer = domain.answer(state, query, now);
  expect(answer.items).toHaveLength(1);
  expect(answer.items[0]).toMatchObject({ stop: { scheduledAt: at('07:00'), evidence: { kind: 'gps', at: at('07:03'), minutesLate: 3 } },
    portAuthority: { scheduledAt: at('07:40'), evidence: { kind: 'prediction', at: at('07:46'), sourceAt: at('07:10'), minutesLate: 6 } } });
  domain.fold(state, { records: [sample(2, '07:43')] }, now);
  answer = domain.answer(state, query, now);
  expect(answer.items[0]!.portAuthority!.evidence).toMatchObject({ kind: 'gps', minutesLate: 3 });
  expect(parseEarlierAnswer(answer, query)).toEqual(answer);
  expect(JSON.stringify(answer)).not.toMatch(/PRIVATE|vehicle|tripInstance|T1@|lat|lon|context/);
});

it('discards both prediction kinds for stopped calls and GPS passes while keeping the newest unpassed prediction', () => {
  const domain = createEarlierDomain(ds), state = fresh(), id = 'T1@20261104';
  const predictions = (observedAt: number, predictedAt: number) => ({ tripInstanceId: id, observedAt,
    predictions: [0, 1, 2].flatMap(stopIndex => (['arrival', 'departure'] as const).map(kind => ({
      stopIndex, kind, at: predictedAt, observedAt,
    }))) });
  domain.fold(state, { tripChanges: [predictions(at('07:10'), at('07:46'))] }, now);
  const row = state.trips[id]!;
  expect(Object.keys(row.predictions)).toHaveLength(6);
  domain.fold(state, { records: [sample(0, '07:03')] }, now);
  expect(Object.keys(row.predictions).sort()).toEqual(['1:arrival', '1:departure', '2:arrival', '2:departure']);
  const terminal = ds.stops.find(s => s.id === '3')!;
  domain.fold(state, { records: [{ observation: { tripInstanceId: id, observedAt: at('07:44'), lat: terminal.lat, lon: terminal.lon } }] }, now);
  expect(Object.keys(row.predictions).sort()).toEqual(['1:arrival', '1:departure']);
  const latest = predictions(at('07:45'), at('07:47'));
  domain.fold(state, { tripChanges: [latest, predictions(at('07:40'), at('07:48'))] }, now);
  expect(Object.keys(row.predictions).sort()).toEqual(['1:arrival', '1:departure']);

  // The old fold kept every newest prediction, even where the answer preferred a GPS time.
  const legacy = structuredClone(state);
  legacy.trips[id]!.predictions = Object.fromEntries(latest.predictions.map(p => [`${p.stopIndex}:${p.kind}`, p]));
  const middleQuery = { ...query, stop: '2' };
  expect(domain.answer(state, query, now)).toEqual(domain.answer(legacy, query, now));
  expect(domain.answer(state, middleQuery, now)).toEqual(domain.answer(legacy, middleQuery, now));
  expect(domain.answer(state, query, now).items[0]).toMatchObject({
    stop: { evidence: { kind: 'gps', at: at('07:03') } },
    portAuthority: { evidence: { kind: 'gps-estimate', at: at('07:44') } },
  });
  expect(domain.answer(state, middleQuery, now).items[0]?.stop.evidence).toMatchObject({
    kind: 'prediction', at: at('07:47'), sourceAt: at('07:45'),
  });
});

it('skips malformed rows and skipped stops and gives rows priority over old objects', () => {
  const domain = createEarlierDomain(ds), state = fresh();
  const legacy = prediction();
  const skippedStops = [1];
  const skipped = { ...legacy.predictions[0]!, stopIndex: 1 };
  const oldState = fresh();
  domain.fold(oldState, { tripChanges: [{ ...legacy, skippedStops, predictions: [...legacy.predictions, skipped] }] }, now);
  expect(oldState.trips[legacy.tripInstanceId]?.predictions).toEqual({ '2:arrival': legacy.predictions[0] });
  domain.fold(state, { tripChanges: [{ ...legacy, skippedStops, predictions: [{ ...skipped, stopIndex: 0 }],
    predictionRows: [[0, 60], [0, 60, 0, 0], [0, 1.5, 0], [0, 60, 2], '0,60,0', [0, '60', 0],
      [0, Number.MAX_SAFE_INTEGER + 1, 0], [0, Number.MAX_SAFE_INTEGER, 0], [2, 2160, 0], [1, 2160, 0]] }] }, now);
  expect(state.trips).toEqual(oldState.trips);
  const malformed = fresh();
  domain.fold(malformed, { tripChanges: [{ ...legacy, predictionRows: 'bad container' }] }, now);
  expect(malformed.trips[legacy.tripInstanceId]?.predictions).toEqual({});
});

it('never converts a missing stop call, future report, first sighting at the boarding stop, or wrong stop into departure', () => {
  const d = createEarlierDomain(ds), state = fresh();
  d.fold(state, { records: [sample(0, '07:03'), sample(1, '09:00'), { observation: { tripInstanceId: 'T1@20261104', observedAt: at('07:30') } },
    { observation: { ...sample(1, '07:24').observation, stopCall: { status: 'stopped_at', stopIndex: 1, stopId: 'wrong' } } }] }, now);
  expect(d.answer(state, query, now).items).toEqual([]);
  d.fold(state, { records: [sample(2, '07:45')] }, now);
  const unknown = d.answer(state, { ...query, stop: '2' }, now).items[0]!.stop;
  expect(unknown).toEqual({ scheduledAt: null, evidence: null }); // GTFS interpolated time is not official.
});

it('clears cancelled/skipped predictions without erasing GPS or inventing cancellation on missing feeds', () => {
  const d = createEarlierDomain(ds), state = fresh();
  d.fold(state, { records: [sample(0, '07:03'), sample(1, '07:23')], tripChanges: [prediction()] }, now);
  d.fold(state, { tripChanges: [{ ...prediction(), observedAt: at('07:09'), cancelled: true }] }, now);
  expect(d.answer(state, query, now).items[0]!.portAuthority!.evidence!.kind).toBe('prediction');
  d.fold(state, { tripChanges: [{ ...prediction(), cancelled: true }] }, now);
  expect(d.answer(state, query, now).items[0]!.portAuthority!.evidence).toBeNull();
  expect(d.answer(state, query, now).items[0]!.stop.evidence!.kind).toBe('gps');
});

it('includes previous service-day overnight trips in Eastern today, excludes yesterday, and filters route/direction', () => {
  const d = createEarlierDomain(ds), state = fresh();
  d.fold(state, { records: [sample(0, '00:13', 'T2@20261103'), sample(2, '01:03', 'T2@20261103')] }, now);
  expect(d.answer(state, query, now).items[0]!.stop).toMatchObject({ scheduledAt: at('00:10'), evidence: { minutesLate: 3 } });
  expect(d.answer(state, { ...query, direction: 1 }, now).items).toEqual([]);
  expect(d.answer(state, { ...query, route: '165T' }, now).items).toEqual([]);
});

it('validates query and answer strictly, including source clocks, duplicates and guessed delays', () => {
  const valid = 'route=165&stop=1&direction=0';
  expect(parseEarlierQuery(new URLSearchParams(valid), ds)).toEqual(query);
  for (const q of ['', valid + '&vehicle=x', valid + '&route=165', valid.replace('stop=1', 'stop=999'), valid.replace('direction=0', 'direction=2')])
    expect(parseEarlierQuery(new URLSearchParams(q), ds)).toBeUndefined();
  const d = createEarlierDomain(ds), state = fresh(); d.fold(state, { records: [sample(0, '07:03'), sample(2, '07:43')] }, now);
  const a = d.answer(state, query, now);
  a.items[0]!.stop.evidence!.minutesLate = 999;
  expect(parseEarlierAnswer(a, query)).toBeUndefined();
});

it('keeps checkpoint and answer unchanged after denied budget or crash, then replays without duplicate rows', () => {
  const h = harness();
  h.insert(at('07:03'), [sample(0, '07:03')]); h.insert(at('07:43'), [sample(2, '07:43')]);
  h.projection.fold(now, () => false); expect(h.projection.answer(query, now)).toBeUndefined();
  h.crash(true); h.projection.fold(now + 300_000, () => true); expect(h.projection.answer(query, now)).toBeUndefined();
  h.crash(false); const restarted = new EarlierBuses(h.storage, ds, 'ctx'); restarted.fold(now + 600_000, () => true);
  expect(restarted.answer(query, now + 600_000)!.items).toHaveLength(1);
  restarted.fold(now + 900_000, () => true);
  expect(restarted.answer(query, now + 900_000)!.items).toHaveLength(1);
  expect(new EarlierBuses(h.storage, ds, 'other-context').answer(query, now)).toBeUndefined();
});

it('folds a bounded page, persists through journal pruning, and exposes gaps without joining other schedules', () => {
  const h = harness();
  for (let i = 0; i < 30; i++) h.insert(at('07:03') + i * 30_000, [sample(0, '07:03')]);
  h.insert(at('07:43'), [sample(2, '07:43')], 'other');
  h.projection.fold(now, () => true);
  expect(h.projection.answer(query, now)!.through).toBe(at('07:03') + 23 * 30_000);
  h.projection.fold(now + 30_000, () => true);
  expect(h.projection.answer(query, now)!.gap).toBe(true);
  expect(h.projection.answer(query, now)!.items).toEqual([]);
  h.insert(at('07:44'), [sample(2, '07:43')]);
  h.projection.fold(now + 330_000, () => true);
  h.db.exec('DELETE FROM dale_history_batches');
  expect(h.projection.answer(query, now + 330_000)!.items).toHaveLength(1);
});

it.each([
  ['predictions-payload-limit', 'ok', false],
  ['payload-limit', 'ok', true],
  [undefined, 'unavailable', true],
])('reports gaps for omission %s and feed state %s: %s', (omissionReason, feedState, gap) => {
  const h = harness();
  h.insert(at('07:03'), [sample(0, '07:03')], 'ctx', { omissionReason, quality: { feedState } });
  h.projection.fold(now, () => true);
  expect(h.projection.answer(query, now)).toMatchObject({ gap });
});

it('retains normalized predictions only when opted in; original journal transaction is unchanged', () => {
  const h = harness(), journal = new HistoryJournal(h.storage, ds, 'ctx', true, true);
  journal.setEnabled(true, NOW);
  const attempt = journal.beginAttempt(NOW)!;
  const feed: NormalizedFeed = { feed: { state: 'ok', timestamp: NOW }, observations: [], updates: [] };
  journal.complete(attempt, feed, NOW, { ...feed, updates: [{ ...prediction(), observedAt: NOW, predictions: prediction().predictions.map(p => ({ ...p, observedAt: NOW })), cancelled: false, skippedStops: [] }] });
  const body = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches').get()!.body));
  expect(body.tripChanges[0].predictionRows).toEqual([[2, (at('07:46') - NOW) / 1000, 0]]);
  expect(body.tripChanges[0]).not.toHaveProperty('predictions');
});

it('keeps the buses that already left today through a schedule switch, except trips that changed', () => {
  const left = (h: ReturnType<typeof harness>) => {
    h.insert(at('07:03'), [sample(0, '07:03')]); h.insert(at('07:43'), [sample(2, '07:43')]);
    h.projection.fold(at('07:44'), () => true);
    expect(h.projection.answer(query, at('07:44'))!.items).toHaveLength(1);
    h.insert(at('07:45'), [], 'ctx'); // one more poll before the switch, never folded by the old schedule
    h.insert(at('07:46'), [], 'new');
  };
  const same = harness(); left(same);
  const kept = new EarlierBuses(same.storage, ds, 'new');
  expect(kept.answer(query, at('07:46'))).toBeUndefined();
  kept.fold(at('07:46'), () => true);
  expect(kept.answer(query, at('07:46'))).toMatchObject({ coverageStart: at('07:03'), through: at('07:46'), gap: true,
    items: [{ route: '165', stop: { evidence: { at: at('07:03') } } }] });
  expect(new EarlierBuses(same.storage, ds, 'new').answer(query, at('07:46'))!.items).toHaveLength(1); // saved

  for (const change of [
    (t: Trip) => { t.times = t.times.map(s => s + 60); },
    (t: Trip) => { t.arrivals = t.arrivals!.map(s => s! + 60); },
    (t: Trip) => { t.id = 'T1-renamed'; },
    (t: Trip, data: typeof ds) => { data.patterns.find(p => p.id === t.patternId)!.noDropOff = [2]; },
    (t: Trip, data: typeof ds) => { // the same trip, stops and times as a 166
      const was = data.patterns.find(p => p.id === t.patternId)!, route = data.routes.find(r => r.id === was.routeId)!;
      data.routes.push({ ...route, id: 'as-166', shortName: '166' });
      data.patterns.push({ ...was, id: 'as-166', routeId: 'as-166' });
      t.patternId = 'as-166';
    },
  ]) {
    const h = harness(), data = structuredClone(ds); left(h);
    change(data.trips.find(t => t.id === 'T1')!, data);
    const changed = new EarlierBuses(h.storage, data, 'new');
    changed.fold(at('07:46'), () => true);
    for (const route of ['165', '166'])
      expect(changed.answer({ ...query, route }, at('07:46'))).toMatchObject({ coverageStart: at('07:46'), items: [] });
  }
});

it('says there is a gap when a rollback skipped polls the returning schedule never saved', () => {
  const h = harness(); // 'ctx' is the older schedule
  h.insert(at('07:03'), [sample(0, '07:03')]);
  h.projection.fold(at('07:03'), () => true);
  h.insert(at('07:43'), [sample(2, '07:43')], 'new');
  new EarlierBuses(h.storage, ds, 'new').fold(at('07:43'), () => false); // its save is refused, then a rollback
  h.insert(at('07:44'), []);
  const older = new EarlierBuses(h.storage, ds, 'ctx');
  older.fold(at('07:44'), () => true);
  expect(older.answer(query, at('07:44'))).toMatchObject({ gap: true, items: [] });
  h.insert(at('07:45'), [], 'new');
  const back = new EarlierBuses(h.storage, ds, 'new');
  back.fold(at('07:45'), () => true);
  expect(back.answer(query, at('07:45'))).toMatchObject({ coverageStart: at('07:03'), gap: true, items: [] });
});

it('does not carry a list from another day through a schedule switch', () => {
  const h = harness();
  h.insert(at('07:03'), [sample(0, '07:03')]); h.insert(at('07:43'), [sample(2, '07:43')]);
  h.projection.fold(at('07:44'), () => true);
  const tomorrow = at('07:46') + 86_400_000;
  h.insert(tomorrow, [], 'new');
  const next = new EarlierBuses(h.storage, ds, 'new');
  next.fold(tomorrow, () => true);
  expect(next.answer(query, tomorrow)).toMatchObject({ coverageStart: tomorrow, gap: false, items: [] });
});

it('starts a new schedule at its own first batch, without claiming coverage from the old schedule', () => {
  const h = harness();
  h.insert(at('06:00'), [], 'old-context');
  h.insert(at('07:00'), [], 'old-context');
  h.projection.fold(now, () => true);
  expect(h.projection.answer(query, now)).toBeUndefined();
  h.insert(at('07:03'), [sample(0, '07:03')]);
  h.insert(at('07:03') + 30_000, [sample(1, '07:03')]);
  const restarted = new EarlierBuses(h.storage, ds, 'ctx');
  restarted.fold(now, () => true);
  expect(restarted.answer(query, now)).toMatchObject({ coverageStart: at('07:03'), gap: false, items: [{ route: '165' }] });
});

for (const extra of [{}, { omissionReason: 'synthetic' }, { quality: { feedState: 'unavailable' } }]) {
  it(`resets daily coverage and gaps at Eastern midnight, not UTC midnight (${JSON.stringify(extra)})`, () => {
    const h = harness(), first = Date.parse('2026-11-03T23:50:00-05:00');
    const interval = Object.keys(extra).length ? 30_000 : 60_000;
    h.insert(first, [], 'ctx', extra);
    h.insert(first + interval, []); // Isolate batch failures from the polling-gap trigger.
    h.projection.fold(first + interval, () => true);
    expect(h.projection.answer(query, first + interval)!.gap).toBe(true);
    const midnight = Date.parse('2026-11-04T00:00:00-05:00');
    expect(h.projection.answer(query, midnight)).toBeUndefined(); // Yesterday is never today's coverage.
    h.insert(midnight, []);
    h.insert(midnight + 30_000, []);
    h.projection.fold(midnight + 60_000, () => true);
    expect(h.projection.answer(query, midnight + 60_000)).toMatchObject({ coverageStart: midnight, through: midnight + 30_000, gap: false });
    // UTC's next date starts at 7 PM Eastern. It must not reset today's gap.
    const utcMidnight = Date.parse('2026-11-05T00:00:00Z');
    h.insert(utcMidnight, []);
    h.projection.fold(utcMidnight, () => true);
    expect(h.projection.answer(query, utcMidnight)).toMatchObject({ coverageStart: midnight, gap: true });
  });
}

for (const delayed of [false, true]) {
  it(`bypasses the five-minute throttle at Eastern midnight, with delayed batch: ${delayed}`, () => {
    const h = harness(), midnight = at('00:00');
    h.insert(midnight - 30_000, []);
    h.projection.fold(midnight - 30_000, () => true);
    expect(h.projection.answer(query, midnight - 30_000)).toBeDefined();
    if (delayed) {
      h.projection.fold(midnight, () => { throw Error('no batch needs no writes'); });
      expect(h.projection.answer(query, midnight)).toBeUndefined();
    }
    const first = midnight + (delayed ? 30_000 : 0);
    h.insert(first, []);
    h.projection.fold(first, () => true);
    expect(h.projection.answer(query, first)).toMatchObject({ coverageStart: first, through: first, gap: false });
    h.insert(first + 30_000, []);
    let reserves = 0;
    h.projection.fold(first + 30_000, () => { reserves++; return true; });
    expect(reserves).toBe(0);
    expect(h.projection.answer(query, first + 30_000)!.through).toBe(first);
  });
}

it('retries a denied midnight fold on the next collection tick without moving its checkpoint', () => {
  const h = harness(), midnight = at('00:00');
  h.insert(midnight - 30_000, []);
  h.projection.fold(midnight - 30_000, () => true);
  h.insert(midnight, []);
  let reserves = 0;
  h.projection.fold(midnight, () => { reserves++; return false; });
  expect(reserves).toBe(1);
  expect(h.projection.answer(query, midnight)).toBeUndefined();
  h.insert(midnight + 30_000, []);
  h.projection.fold(midnight + 30_000, () => true);
  expect(h.projection.answer(query, midnight + 30_000)).toMatchObject({ coverageStart: midnight, through: midnight + 30_000, gap: false });
});

it('retains overnight evidence while resetting the day, and preserves new-day failures across a crash and paged replay', () => {
  const h = harness(), midnight = at('00:00');
  h.insert(midnight - 30_000, []);
  h.projection.fold(midnight - 1, () => true);
  for (let i = 0; i < 28; i++) h.insert(midnight + i * 30_000, i === 26 ? [sample(0, '00:13', 'T2@20261103')] : [],
    'ctx', i === 0 ? { quality: { feedState: 'unavailable' } } : {});
  h.insert(at('01:03'), [sample(2, '01:03', 'T2@20261103')]);
  h.crash(true); h.projection.fold(now, () => true);
  expect(h.projection.answer(query, now)).toBeUndefined();
  h.crash(false);
  const restarted = new EarlierBuses(h.storage, ds, 'ctx');
  restarted.fold(now, () => true);
  expect(restarted.answer(query, now)).toMatchObject({ coverageStart: midnight, through: midnight + 23 * 30_000, gap: true });
  restarted.fold(now + 30_000, () => true);
  expect(restarted.answer(query, now)).toMatchObject({ coverageStart: midnight, gap: true,
    items: [{ stop: { scheduledAt: at('00:10'), evidence: { at: at('00:13') } } }] });
});

for (const [before, after] of [
  ['2026-03-08T01:59:30-05:00', '2026-03-08T03:00:00-04:00'],
  ['2026-11-01T01:59:30-04:00', '2026-11-01T01:00:00-05:00'],
]) it(`keeps continuous daily coverage through the DST change at ${after}`, () => {
  const h = harness(), a = Date.parse(before!), b = Date.parse(after!);
  h.insert(a, []); h.projection.fold(a, () => true);
  h.insert(b, []);
  const restarted = new EarlierBuses(h.storage, ds, 'ctx');
  restarted.fold(b, () => true);
  expect(restarted.answer(query, b)).toMatchObject({ coverageStart: a, through: b, gap: false });
});

it('router is off by default and refuses malformed input without forwarding', async () => {
  const router = createRouter(ds); let calls = 0;
  const env = { EARLIER_BUSES: 'public', FEED: { idFromName: () => 'one', get: () => ({ fetch: async () => { calls++; return Response.json({ state: 'unavailable' }, { status: 503 }); } }) } };
  const req = (q = 'route=165&stop=1&direction=0') => new Request(`https://worker.test/v1/earlier-buses?${q}`);
  expect((await router.fetch(req(), { ...env, EARLIER_BUSES: undefined } as never)).status).toBe(404);
  expect((await router.fetch(req('route=165'), env as never)).status).toBe(400);
  expect(calls).toBe(0);
  expect((await router.fetch(req(), env as never)).status).toBe(503); expect(calls).toBe(1);
});

it('Durable Object reads return projection only, without network calls or journal writes', async () => {
  const h = harness(), context = await historyContextKey(ds);
  h.insert(at('07:03'), [sample(0, '07:03')], context); h.insert(at('07:43'), [sample(2, '07:43')], context);
  new EarlierBuses(h.storage, ds, context).fold(now, () => true);
  const saved = new Map<string, unknown>(); let network = 0;
  const storage = { ...h.storage, get: async <T,>(k: string) => saved.get(k) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, v); },
    getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} };
  const Feed = createFeedClass(ds, (async () => { network++; throw Error('no network'); }) as typeof fetch, () => now);
  const object = new Feed({ storage, blockConcurrencyWhile: async <T,>(cb: () => Promise<T>) => cb() }, { EARLIER_BUSES: 'public' } as never);
  const response = await object.fetch(new Request('https://do.test/v1/earlier-buses?route=165&stop=1&direction=0'));
  expect(response.status).toBe(200); expect((await response.json() as { items: unknown[] }).items).toHaveLength(1);
  expect(network).toBe(0);
});

it('uses Eastern calendar today and GTFS noon anchor through both daylight-saving changes', () => {
  for (const [date, seconds, expected, source] of [
    ['20261101', 1 * 3600 + 30 * 60, '2026-11-01T06:30:00Z', '2026-11-01T06:33:00Z'],
    ['20270314', 3 * 3600 + 30 * 60, '2027-03-14T07:30:00Z', '2027-03-14T07:33:00Z'],
  ] as const) {
    const data = structuredClone(ds);
    for (const c of Object.values(data.calendars)) c.days = [true, true, true, true, true, true, true];
    const trip = data.trips.find(t => t.id === 'T1')!;
    trip.times = [seconds, seconds + 600, seconds + 2400]; trip.arrivals = [...trip.times];
    const d = createEarlierDomain(data), state = fresh(), stamp = Date.parse(source), testNow = stamp + 3600_000;
    const a = sample(0, '07:03', `T1@${date}`), b = sample(2, '07:43', `T1@${date}`);
    a.observation.observedAt = stamp; b.observation.observedAt = stamp + 2400_000;
    d.fold(state, { records: [a, b] }, testNow);
    expect(d.answer(state, query, testNow).items[0]!.stop).toMatchObject({ scheduledAt: Date.parse(expected), evidence: { minutesLate: 3 } });
  }
});

it('returns only the latest five exact scheduled trips', () => {
  const data = structuredClone(ds), original = data.trips.find(t => t.id === 'T1')!;
  data.trips.push(...Array.from({ length: 6 }, (_, i) => ({ ...original, id: `EXTRA${i}`, times: original.times.map(s => s + i * 60) })));
  const domain = createEarlierDomain(data), state = fresh();
  domain.fold(state, { records: data.trips.filter(t => t.id.startsWith('EXTRA')).flatMap(t => [0, 2].map(index => ({ observation: {
    tripInstanceId: `${t.id}@20261104`, observedAt: at(index === 0 ? '07:10' : '07:50'),
    stopCall: { status: 'stopped_at', stopIndex: index, stopId: index === 0 ? '1' : '3' },
  } }))) }, now);
  const answer = domain.answer(state, query, now);
  expect(answer.items).toHaveLength(5);
  expect(answer.items.map(i => i.stop.scheduledAt)).toEqual([5, 4, 3, 2, 1].map(i => at('07:00') + i * 60_000));
});

it('keeps a full day of GPS estimates across parts and lists the latest departure after restart', () => {
  const { data, trips, fixes } = longRuns(49), h = harness(data);
  const latest = at('22:00'), earlier = latest - 30_000;
  const scheduledEnd = (trip: Trip) => at('00:00') + trip.times.at(-1)! * 1000;
  const earlyRecords = fixes(trips.slice(0, -1), '20261104', scheduledEnd);
  const latestRecords = fixes(trips.slice(-1), '20261104', scheduledEnd);
  h.insert(earlier, earlyRecords);
  h.projection.fold(earlier, () => true);
  h.insert(latest, latestRecords);
  h.projection.fold(latest + 300_000, () => true);

  const saved = h.saved();
  expect(saved).toMatchObject({ checkpoint: latest, through: latest, gap: false });
  expect(Object.keys(saved.trips)).toHaveLength(3400);
  expect(Object.keys(saved.trips['SYN-TRIP-3399@20261104']!.est!)).toHaveLength(48);
  expect(Buffer.byteLength(h.body())).toBeGreaterThan(1_800_000);
  expect(h.parts().length).toBeGreaterThan(1);
  expect(h.parts().every(part => Buffer.byteLength(part) < 2_000_000)).toBe(true);

  const queryNow = latest + 300_000;
  const domain = createEarlierDomain(data);
  const expected = { ...fresh(), coverageStart: earlier, through: latest, checkpoint: latest };
  domain.fold(expected, { records: earlyRecords }, queryNow);
  domain.fold(expected, { records: latestRecords }, queryNow);
  domain.stamp(expected.trips);
  expect(h.body() === JSON.stringify({ ...expected, lastSuccessAt: queryNow })).toBe(true);
  const answer = new EarlierBuses(h.storage, data, 'ctx').answer(query, queryNow);
  expect(answer).toEqual(h.projection.answer(query, queryNow));
  expect(answer?.items).toHaveLength(5);
  expect(answer?.items[0]).toMatchObject({ stop: { scheduledAt: at('21:00') },
    portAuthority: { evidence: { kind: 'gps-estimate', at: at('21:24') } } });
});

it('removes stale higher parts on a smaller commit and rolls back all parts if the delete fails', () => {
  const { data, trips, fixes } = longRuns(49, 800, (now - at('00:00')) / 1000), h = harness(data);
  const tomorrow = Date.parse('2026-11-05T03:00:00-05:00');
  h.insert(now, fixes(trips, '20261104', () => now));
  h.projection.fold(now, () => true);
  const before = h.parts();
  expect(before.length).toBeGreaterThan(2);

  h.insert(tomorrow, []);
  h.crash(true, 'DELETE FROM dale_earlier_buses_parts');
  h.projection.fold(tomorrow, () => true);
  expect(h.parts()).toEqual(before);
  expect(h.projection.answer(query, now)?.through).toBe(now);
  h.crash(false);
  const reservations: number[] = [];
  h.projection.fold(tomorrow + 30_000, units => { reservations.push(units); return true; });
  expect(h.parts()).toHaveLength(1);
  expect(reservations).toEqual([1 + before.length]); // The counter, one rewritten part and every deleted row.
  expect(h.saved()).toMatchObject({ checkpoint: tomorrow, gap: false });
  expect(h.saved().trips).toEqual({});
  expect(new EarlierBuses(h.storage, data, 'ctx').answer(query, tomorrow)?.items).toEqual([]);
});

it('reads and preserves the legacy row, then prefers the new parts with intact surrogate pairs', () => {
  const prefix = '{"v":1,"context":"';
  const context = 'x'.repeat(249_999 - prefix.length) + '🚍'; // Put the high surrogate at the end of the first part.
  const h = harness(ds, context), first = at('07:03'), next = first + 30_000;
  const legacy = { ...fresh(), context, checkpoint: first, through: first, coverageStart: first, gap: true };
  createEarlierDomain(ds).fold(legacy, { records: [sample(0, '07:03'), sample(1, '07:03')] }, first);
  const original = JSON.stringify(legacy);
  h.db.prepare('INSERT INTO dale_earlier_buses(id,body) VALUES(1,?)').run(original);
  expect(h.parts()).toEqual([]);
  expect(h.projection.answer(query, now)).toMatchObject({ through: first, gap: true, items: [{ route: '165' }] });

  h.insert(next, []);
  h.projection.fold(now, () => true);
  expect(h.parts()).toHaveLength(2);
  expect(h.db.prepare('SELECT body FROM dale_earlier_buses WHERE id=1').get()?.body === original).toBe(true);
  createEarlierDomain(ds).stamp(legacy.trips);
  expect(h.body() === JSON.stringify({ ...legacy, checkpoint: next, through: next, lastSuccessAt: now })).toBe(true);
  expect(new EarlierBuses(h.storage, ds, context).answer(query, now)).toEqual(h.projection.answer(query, now));
});

it('Codex #525 keeps the newer copy when a rolled-back Worker saved the single row after the parts', () => {
  const h = harness(), first = at('07:03'), next = first + 30_000;
  h.insert(first, []);
  h.projection.fold(first, () => true);
  expect(h.parts()).toHaveLength(1);
  const older = { ...h.saved(), checkpoint: first - 60_000, through: first - 60_000 };
  h.db.prepare('INSERT INTO dale_earlier_buses(id,body) VALUES(1,?)').run(JSON.stringify(older));
  expect(new EarlierBuses(h.storage, ds, 'ctx').answer(query, now)?.through).toBe(first);
  const newer = { ...h.saved(), checkpoint: next, through: next };
  h.db.prepare('UPDATE dale_earlier_buses SET body=? WHERE id=1').run(JSON.stringify(newer));
  expect(new EarlierBuses(h.storage, ds, 'ctx').answer(query, now)?.through).toBe(next);
});

it('reserves a write for each part plus the deletes and the counter and keeps the checkpoint on refusal', () => {
  const { data, trips, fixes } = longRuns(49, 800, (now - at('00:00')) / 1000), h = harness(data);
  const first = now - 30_000;
  h.insert(first, []);
  h.projection.fold(first, () => true);
  const before = h.parts(), reservations: number[] = [];
  h.insert(now, fixes(trips, '20261104', () => now));
  h.projection.fold(now + 300_000, units => { reservations.push(units); return false; });
  expect(h.parts()).toEqual(before);
  expect(h.projection.answer(query, now)?.through).toBe(first);
  const restarted = new EarlierBuses(h.storage, data, 'ctx');
  expect(restarted.answer(query, now)?.through).toBe(first);
  restarted.fold(now, units => { reservations.push(units); return true; });
  expect(h.parts().length).toBeGreaterThan(2);
  expect(reservations).toEqual([1 + h.parts().length, 1 + h.parts().length]);
  expect(h.saved().checkpoint).toBe(now);
});

it('refuses unsafe storage but advances an oversized trip page with an explicit gap', () => {
  const h = harness(); let reserves = 0;
  h.insert(at('07:03'), [sample(0, '07:03')]); h.insert(at('07:43'), [sample(2, '07:43')]);
  h.databaseSize(1_800_000_000);
  h.projection.fold(now, () => { reserves++; return true; });
  expect(reserves).toBe(0); expect(h.projection.answer(query, now)).toBeUndefined();
  expect(h.refusals).toEqual([{ reason: 'storage-limit', at: now }]);
  // D106: the old 450 MB room no longer stops it; the shared headroom is 1.8 GB.
  h.databaseSize(450_000_000); h.projection.fold(now + 300_000, () => { reserves++; return true; });
  expect(reserves).toBe(1); expect(h.projection.answer(query, now + 300_000)!.items).toHaveLength(1);
  const data = structuredClone(ds), t = data.trips.find(t => t.id === 'T1')!;
  data.trips = Array.from({ length: EARLIER_MAX_TRIPS + 1 }, (_, i) => ({ ...t, id: `CAP${i}` }));
  const full = harness(data);
  for (let offset = 0; offset < EARLIER_MAX_TRIPS + 1; offset += 500) {
    full.insert(at('07:03') + offset, data.trips.slice(offset, offset + 500).map(trip => ({ observation: {
      tripInstanceId: `${trip.id}@20261104`, observedAt: at('07:03'), stopCall: { status: 'stopped_at', stopIndex: 0, stopId: '1' },
    } })));
  }
  let beyondLimitReserves = 0;
  full.projection.fold(now, () => { beyondLimitReserves++; return true; });
  expect(beyondLimitReserves).toBe(1);
  expect(full.refusals).toEqual([{ reason: 'payload-limit', at: now }]);
  expect(full.projection.answer(query, now)).toMatchObject({ gap: true, through: at('07:03') + EARLIER_MAX_TRIPS, items: [] });
  const saved = full.saved();
  expect(saved.checkpoint).toBe(at('07:03') + EARLIER_MAX_TRIPS);
  expect(Object.keys(saved.trips).length).toBeLessThanOrEqual(EARLIER_MAX_TRIPS);
  full.insert(at('07:43'), [], 'ctx');
  const restarted = new EarlierBuses(full.storage, data, 'ctx');
  restarted.fold(now + 300000, () => true);
  expect(restarted.answer(query, now + 300000)).toMatchObject({ gap: true, through: at('07:43') });
});


it('drops all predictions to fit a page while keeping its new GPS evidence and leaving gap false', () => {
  const { data, trips } = longRuns(100, 1200), h = harness(data);
  const first = at('07:03'), next = first + 30_000;
  h.insert(first, [], 'ctx', { tripChanges: [prediction()] });
  h.projection.fold(now, () => true);
  expect(h.saved().trips['T1@20261104']?.predictions).toHaveProperty('2:arrival');
  const updates = { tripChanges: trips.map(trip => ({ tripInstanceId: `${trip.id}@20261104`, observedAt: next,
    predictions: trip.times.map((_, stopIndex) => ({ stopIndex, kind: 'arrival', observedAt: next, at: at('07:45') })) })) };
  const records = [sample(0, '07:03'), sample(1, '07:03')];
  const unbounded = h.saved();
  createEarlierDomain(data).fold(unbounded, { records, ...updates }, now);
  expect(Buffer.byteLength(JSON.stringify(unbounded))).toBeGreaterThan(EARLIER_MAX_BYTES);

  h.insert(next, records, 'ctx', updates);
  h.projection.fold(now + 300_000, () => true);
  const saved = h.saved();
  expect(saved).toMatchObject({ checkpoint: next, through: next, gap: false });
  expect(Object.values(saved.trips).every(row => Object.keys(row.predictions).length === 0)).toBe(true);
  expect(new EarlierBuses(h.storage, data, 'ctx').answer(query, now)?.items[0]?.stop.evidence).toMatchObject({ kind: 'gps', at: first });
});

it('omits an oversized GPS page atomically, retains prior evidence, then continues replay after restart', () => {
  const { data, trips, fixes } = longRuns(180, 2600, 7 * 3600 + 180);
  const h = harness(data);
  h.insert(at('07:03'), [sample(0, '07:03')]);
  h.projection.fold(now, () => true);
  const before = h.body(), records = fixes(trips, '20261104', () => at('07:03'));
  const unbounded = h.saved();
  createEarlierDomain(data).fold(unbounded, { records }, now);
  expect(Buffer.byteLength(JSON.stringify(unbounded))).toBeGreaterThan(EARLIER_MAX_BYTES);
  h.insert(at('07:04'), records);
  h.projection.fold(now + 300000, () => false);
  expect(h.body()).toBe(before);
  h.crash(true); new EarlierBuses(h.storage, data, 'ctx').fold(now + 300000, () => true);
  expect(h.body()).toBe(before);
  h.crash(false); new EarlierBuses(h.storage, data, 'ctx').fold(now + 300000, () => true);
  const saved = h.saved();
  expect(saved).toMatchObject({ checkpoint: at('07:04'), through: at('07:04'), gap: true });
  expect(saved.trips).toEqual(JSON.parse(before).trips);
  expect(Buffer.byteLength(h.body())).toBeLessThanOrEqual(1000000);
  h.insert(at('07:43'), [sample(2, '07:43')]);
  const restarted = new EarlierBuses(h.storage, data, 'ctx');
  restarted.fold(now + 600000, () => true);
  expect(restarted.answer(query, now + 600000)).toMatchObject({ gap: true, through: at('07:43'),
    items: [{ stop: { evidence: { at: at('07:03') } } }] });
}, 20_000); // A 9 MB page: about a second here, and over the usual 5 on a busy GitHub runner (Dec 29, 2026).

it('shares pure pruning with normal folding for stale, future, unknown and inactive service trips', () => {
  const domain = createEarlierDomain(ds), through = Date.parse('2026-11-05T00:00:00-05:00');
  const row = { gps: { 0: at('07:03') }, predictions: {} };
  const input = Object.fromEntries(['T1@20261103', 'T1@20261104', 'T2@20261104', 'T1@20261105',
    'T1@20261106', 'unknown@20261105', 'T1@invalid'].map(id => [id, structuredClone(row)]));
  const before = structuredClone(input), expected = {
    'T1@20261104': row, 'T2@20261104': row, 'T1@20261105': row,
  };
  expect(domain.prune(input, through)).toEqual(expected);
  expect(input).toEqual(before);
  const state = { ...fresh(), trips: structuredClone(input) };
  domain.fold(state, {}, through);
  expect(state.trips).toEqual(expected);
  // Thanksgiving explicitly removes WK service in the synthetic calendar.
  expect(domain.prune({ 'T1@20261126': row }, Date.parse('2026-11-26T12:00:00-05:00'))).toEqual({});
});

it('drops finished trips from yesterday after 3 a.m. so a full two days never fills the trip limit (Neon #424 P2.1)', () => {
  const domain = createEarlierDomain(ds), day = (clock: string) => Date.parse(`2026-11-05T${clock}:00-05:00`);
  const old = { gps: { 0: at('07:03') }, predictions: {}, progress: [at('07:43'), 2] as [number, number] };
  const overnight = { gps: { 0: at('23:58') }, predictions: {}, progress: [day('00:20'), 2] as [number, number] };
  const predicted = { gps: {}, predictions: { '2:arrival': { stopIndex: 2, kind: 'arrival' as const, at: day('03:40'), observedAt: day('03:05') } } };
  const input = { 'T1@20261104': old, 'T2@20261104': overnight, 'T1@20261103': predicted, 'T1@20261105': structuredClone(old) };
  // Before 3 a.m. every trip from yesterday stays, as before.
  expect(Object.keys(domain.prune(input, day('02:59'))).sort()).toEqual(['T1@20261104', 'T1@20261105', 'T2@20261104']);
  // After 3 a.m. only today's trips and yesterday's trips that reported today stay.
  expect(Object.keys(domain.prune(input, day('03:00'))).sort()).toEqual(['T1@20261105', 'T2@20261104']);
  const late = { ...input, 'T1@20261104': { ...old, predictions: predicted.predictions } };
  expect(Object.keys(domain.prune(late, day('09:00'))).sort()).toEqual(['T1@20261104', 'T1@20261105', 'T2@20261104']);
});

it('keeps a trip from yesterday scheduled after midnight even when the bus left early, before midnight (CodeRabbit #424)', () => {
  const domain = createEarlierDomain(ds), day = (clock: string) => Date.parse(`2026-11-05T${clock}:00-05:00`);
  const early = { gps: { 0: at('23:58') }, predictions: {}, progress: [at('23:59'), 1] as [number, number] };
  const state = { ...fresh(), through: day('03:00'), trips: domain.prune({ 'T2@20261104': early }, day('03:00')) };
  expect(Object.keys(state.trips)).toEqual(['T2@20261104']);
  expect(domain.answer(state, query, day('03:00')).items).toHaveLength(1);
});

it('uses the 3 a.m. Eastern clock hour on both clock-change days (CodeRabbit #424)', () => {
  const data = structuredClone(ds);
  data.calendars.WK = { ...data.calendars.WK!, start: '20261001', added: [...data.calendars.WK!.added, '20261031', '20270313'] };
  const domain = createEarlierDomain(data), row = { gps: { 0: Date.parse('2026-10-31T07:03:00-04:00') }, predictions: {} };
  // Clocks go back on Nov 1, 2026: 2:30 a.m. is still before 3 a.m., so yesterday's trip stays.
  expect(Object.keys(domain.prune({ 'T1@20261031': row }, Date.parse('2026-11-01T02:30:00-05:00')))).toEqual(['T1@20261031']);
  expect(domain.prune({ 'T1@20261031': row }, Date.parse('2026-11-01T03:00:00-05:00'))).toEqual({});
  // Clocks go ahead on Mar 14, 2027: 3:30 a.m. is past 3 a.m., so it goes.
  const spring = { gps: { 0: Date.parse('2027-03-13T07:03:00-05:00') }, predictions: {} };
  expect(Object.keys(domain.prune({ 'T1@20270313': spring }, Date.parse('2027-03-14T01:59:00-05:00')))).toEqual(['T1@20270313']);
  expect(domain.prune({ 'T1@20270313': spring }, Date.parse('2027-03-14T03:30:00-04:00'))).toEqual({});
});

it.each(['trips', 'bytes'] as const)('prunes restored trips at advanced Eastern through after repeated %s overflows', limit => {
  const midnight = Date.parse('2026-11-05T00:00:00-05:00'), before = midnight - 30_000;
  const oversized = limit === 'bytes' ? longRuns(180, 3400, 300) : undefined;
  const data = oversized?.data ?? structuredClone(ds), trip = data.trips.find(t => t.id === 'T1')!;
  if (limit === 'trips') data.trips.push(...Array.from({ length: EARLIER_MAX_TRIPS + 1 }, (_, i) => ({ ...trip, id: `OVERFLOW${i}` })));
  const h = harness(data);
  h.insert(before, [sample(0, '07:03', 'T1@20261103'), sample(0, '07:03')], 'ctx', { tripChanges: [{
    tripInstanceId: 'T2@20261104', observedAt: before,
    predictions: [{ stopIndex: 0, kind: 'departure', at: midnight + 13 * 60_000, observedAt: before }],
  }] });
  h.projection.fold(before, () => true);
  const initial = h.saved();
  expect(Object.keys(initial.trips).sort()).toEqual(['T1@20261103', 'T1@20261104', 'T2@20261104']);
  const retained = { 'T1@20261104': initial.trips['T1@20261104'], 'T2@20261104': initial.trips['T2@20261104'] };
  // The first oversized page straddles midnight. Subsequent oversized pages must not resurrect old trips.
  h.insert(midnight - 15_000, []);
  for (const pageAt of [midnight, midnight + 300_000]) {
    const records = oversized ? oversized.fixes(oversized.trips, '20261105', () => pageAt) : data.trips.filter(t => t.id.startsWith('OVERFLOW')).map(t => ({ observation: {
      tripInstanceId: `${t.id}@20261105`, observedAt: pageAt, stopCall: { status: 'stopped_at', stopIndex: 0, stopId: '1' },
    } }));
    h.insert(pageAt, records);
    // Delayed replay must prune for through (Nov 5), not the processing clock (Nov 6).
    new EarlierBuses(h.storage, data, 'ctx').fold(pageAt + 86_400_000, () => true);
    const saved = h.saved();
    expect(saved).toMatchObject({ checkpoint: pageAt, through: pageAt, coverageStart: midnight, gap: true });
    expect(saved.trips).toEqual(retained);
    expect(Object.keys(saved.trips).length).toBeLessThanOrEqual(EARLIER_MAX_TRIPS);
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThanOrEqual(EARLIER_MAX_BYTES);
  }
});

it.each([NaN, -1, 1800000000])('refuses unsafe database size %s without checkpoint or reservation', size => {
  const h = harness(); h.insert(at('07:03'), []); h.databaseSize(size);
  let reserves = 0; h.projection.fold(now, () => { reserves++; return true; });
  expect(reserves).toBe(0);
  expect(h.parts()).toEqual([]);
});

it('lists a bus from GPS positions alone, with an estimated Port Authority time, and keeps no coordinates (docs/plans/2026-12-03-gps-arrivals.md)', () => {
  const d = createEarlierDomain(ds), state = fresh();
  const stopIds = ds.patterns.find(p => p.id === ds.trips.find(t => t.id === 'T1')!.patternId)!.stopIds;
  const where = (i: number) => ds.stops.find(s => s.id === stopIds[i])!;
  const between = (i: number) => ({ lat: (where(i).lat! + where(i + 1).lat!) / 2, lon: (where(i).lon! + where(i + 1).lon!) / 2 });
  const fix = (clock: string, p: { lat?: number; lon?: number }) => ({ observation: { tripInstanceId: 'T1@20261104', vehicleId: 'PRIVATE-VEHICLE', lat: p.lat, lon: p.lon, observedAt: at(clock) } });
  // A fix at the boarding stop alone is not a departure: buses wait at the first stop.
  d.fold(state, { records: [fix('07:02', where(0))] }, now);
  expect(d.answer(state, query, now).items).toEqual([]);
  d.fold(state, { records: [fix('07:12', between(0)), fix('07:14', where(1))] }, now);
  expect(d.answer(state, query, now).items).toHaveLength(1);
  d.fold(state, { records: [fix('07:44', where(stopIds.length - 1))] }, now);
  const answer = d.answer(state, query, now);
  expect(answer.items[0]).toMatchObject({ stop: { scheduledAt: at('07:00'), evidence: null },
    portAuthority: { scheduledAt: at('07:40'), evidence: { kind: 'gps-estimate', at: at('07:44'), sourceAt: at('07:44'), minutesLate: 4 } } });
  expect(parseEarlierAnswer(answer, query)).toEqual(answer);
  // Replaying the same fixes changes nothing.
  d.fold(state, { records: [fix('07:14', where(1)), fix('07:44', where(stopIds.length - 1))] }, now);
  expect(d.answer(state, query, now)).toEqual(answer);
  expect(JSON.stringify(state)).not.toMatch(/PRIVATE|"lat"|"lon"|40\.\d{3}/);
  // A stop-call GPS sample still wins over the estimate.
  d.fold(state, { records: [sample(stopIds.length - 1, '07:43')] }, now);
  expect(d.answer(state, query, now).items[0]!.portAuthority!.evidence).toMatchObject({ kind: 'gps', at: at('07:43') });
});

it('does not list a bus parked at the last stop under a trip that has not started (Dec 26, 2026)', () => {
  const d = createEarlierDomain(ds), state = fresh(), end = ds.stops.find(s => s.id === '3')!, middle = ds.stops.find(s => s.id === '2')!;
  const fix = (clock: string, p: { lat?: number; lon?: number }) => ({ observation: { tripInstanceId: 'T1@20261104', vehicleId: 'synthetic', lat: p.lat, lon: p.lon, observedAt: at(clock) } });
  // NJ Transit's 7:00 trip, reported from 4:30 on by the bus still waiting where the trip will end.
  d.fold(state, { records: ['04:30', '05:30', '06:30', '06:58', '07:04'].map(clock => fix(clock, end)) }, now);
  expect(d.answer(state, query, now).items).toEqual([]);
  // It saves nothing, so parked buses never take the places other trips need.
  expect(state.trips).toEqual({});
  // The run itself still counts, at its own time.
  d.fold(state, { records: [fix('07:21', middle), fix('07:43', end)] }, now);
  expect(d.answer(state, query, now).items).toMatchObject([{ portAuthority: { evidence: { kind: 'gps-estimate', at: at('07:43'), minutesLate: 3 } } }]);
});

it('rejects an estimated time whose source time differs from it', () => {
  const d = createEarlierDomain(ds), state = fresh();
  d.fold(state, { records: [sample(0, '07:03'), sample(2, '07:43')] }, now);
  const answer = d.answer(state, query, now);
  const bad = structuredClone(answer); bad.items[0]!.stop.evidence = { ...bad.items[0]!.stop.evidence!, kind: 'gps-estimate', sourceAt: at('07:01') };
  expect(parseEarlierAnswer(bad, query)).toBeUndefined();
  const ok = structuredClone(answer); ok.items[0]!.stop.evidence = { ...ok.items[0]!.stop.evidence!, kind: 'gps-estimate' };
  expect(parseEarlierAnswer(ok, query)).toEqual(ok);
});

it('follows each bus on a trip by itself, across restarts, and keeps no bus number (Dec 26, 2026)', () => {
  const h = harness(), tripInstanceId = 'T1@20261104';
  const start = ds.stops.find(s => s.id === '1')!, middle = ds.stops.find(s => s.id === '2')!;
  const place = (clock: string, vehicleId: string, share: number) => {
    const lat = start.lat! + (middle.lat! - start.lat!) * share, lon = start.lon! + (middle.lon! - start.lon!) * share;
    h.insert(at(clock), [{ observation: { tripInstanceId, vehicleId, observedAt: at(clock), lat, lon } }]);
    new EarlierBuses(h.storage, ds, 'ctx').fold(at(clock), () => true);
  };
  // One bus still short of the stop, the other already past it: read as one bus, the stop would count in between.
  place('07:17', 'PRIVATE-FIRST-BUS', 0.9); place('07:18', 'PRIVATE-OTHER-BUS', 0.2);
  expect(h.saved().trips[tripInstanceId]?.est).toBeUndefined();
  expect(Object.keys(h.saved().trips[tripInstanceId]!.fixes!)).toHaveLength(2);
  place('07:19', 'PRIVATE-FIRST-BUS', 1);
  expect(h.saved().trips[tripInstanceId]?.est).toEqual({ 1: at('07:19') });
  place('07:20', 'PRIVATE-OTHER-BUS', 1);
  expect(h.saved().trips[tripInstanceId]?.est).toEqual({ 1: at('07:19') });
  expect(h.body()).not.toMatch(/PRIVATE/);
  // A bus silent for over 30 minutes is forgotten.
  place('07:51', 'PRIVATE-OTHER-BUS', 1);
  expect(Object.keys(h.saved().trips[tripInstanceId]!.fixes!)).toHaveLength(1);
});

it('judges the age of a saved position by its own bus, not another on the same trip (CodeRabbit #611)', () => {
  const d = createEarlierDomain(ds), state = fresh(), id = 'T1@20261104', stop = (n: number) => ds.stops.find(s => s.id === String(n))!;
  const place = (clock: string, vehicleId: string, position: number) => {
    const a = stop(Math.floor(position) + 1), b = stop(Math.floor(position) + 2), share = position % 1;
    return { observation: { tripInstanceId: id, vehicleId, observedAt: at(clock), lat: a.lat! + (b.lat! - a.lat!) * share, lon: a.lon! + (b.lon! - a.lon!) * share } };
  };
  d.fold(state, { records: [place('07:18', 'one', 0.8)] }, now);
  // The first bus passes stop 1 between its own two positions, while the other's report is half an hour newer.
  d.fold(state, { records: [place('07:20', 'one', 1.1), place('07:49', 'two', 0.5)] }, now);
  expect(state.trips[id]!.est?.[1]).toBeGreaterThan(at('07:18'));
  expect(state.trips[id]!.est?.[1]).toBeLessThan(at('07:20'));
  // Then the silent one ages out, and a rejected position alone never keeps it.
  d.fold(state, { records: [place('07:51', 'two', 0.5)] }, now);
  expect(Object.keys(state.trips[id]!.fixes!)).toHaveLength(1);
});

it('hands the one position kept before buses were told apart to the first bus seen', () => {
  const d = createEarlierDomain(ds), state = fresh(), id = 'T1@20261104', middle = ds.stops.find(s => s.id === '2')!;
  state.trips[id] = { gps: {}, predictions: {}, fix: [at('07:18'), 0.9, -1] };
  d.fold(state, { records: [{ observation: { tripInstanceId: id, vehicleId: 'synthetic', observedAt: at('07:19'), lat: middle.lat!, lon: middle.lon! } }] }, now);
  expect(state.trips[id]).toMatchObject({ est: { 1: at('07:19') } });
  expect(state.trips[id]).not.toHaveProperty('fix');
  expect(Object.values(state.trips[id]!.fixes!)).toEqual([[at('07:19'), expect.any(Number), 1]]);
});

it('brackets a stop between fixes that arrive in different batches', () => {
  const d = createEarlierDomain(ds), state = fresh();
  const stopIds = ds.patterns.find(p => p.id === ds.trips.find(t => t.id === 'T1')!.patternId)!.stopIds;
  const where = (i: number) => ds.stops.find(s => s.id === stopIds[i])!;
  const part = (i: number, f: number) => ({ lat: where(i).lat! + f * (where(i + 1).lat! - where(i).lat!), lon: where(i).lon! + f * (where(i + 1).lon! - where(i).lon!) });
  const fix = (clock: string, p: { lat: number; lon: number }) => ({ observation: { tripInstanceId: 'T1@20261104', observedAt: at(clock), ...p } });
  d.fold(state, { records: [fix('07:20', part(0, 0.8))] }, now);
  expect(d.answer(state, query, now).items).toEqual([]);
  d.fold(state, { records: [fix('07:22', part(1, 0.02))] }, now);
  expect(d.answer(state, query, now).items).toHaveLength(1);
});

it('a delayed replay keeps earlier evidence for a trip a later batch reports again (CodeRabbit #424)', () => {
  const h = harness(), nov5 = (clock: string) => Date.parse(`2026-11-05T${clock}:00-05:00`);
  h.insert(at('07:03'), [sample(0, '07:03')]);
  h.insert(nov5('00:10'), [], 'ctx', { tripChanges: [{ tripInstanceId: 'T1@20261104', observedAt: nov5('00:10'), predictions: [] }] });
  // Processed after 3 a.m.: pruning after the first batch by this clock used to drop the 7:03 boarding.
  h.projection.fold(nov5('03:30'), () => true);
  const saved = h.saved();
  expect(saved.through).toBe(nov5('00:10'));
  expect(saved.trips['T1@20261104']).toMatchObject({ gps: { 0: at('07:03') }, updatedAt: nov5('00:10') });
});

it('reads the saved projection once and queries oldest history only when initializing', () => {
  const h = harness(), queries: string[] = [], exec = h.storage.sql.exec;
  h.storage.sql.exec = (sql, ...args) => { queries.push(sql); return exec(sql, ...args); };
  h.insert(at('07:03'), []);
  h.projection.fold(now, () => true);
  expect(h.projection.answer(query, now)?.through).toBe(at('07:03'));
  expect(h.projection.answer(query, now)?.through).toBe(at('07:03'));
  h.insert(now + 30_000, []);
  h.projection.fold(now + 300_000, () => false);
  expect(h.projection.answer(query, now + 300_000)?.through).toBe(at('07:03'));
  h.projection.fold(now + 600_000, () => true);
  expect(h.projection.answer(query, now + 600_000)?.through).toBe(now + 30_000);
  expect(queries.filter(sql => sql.includes('SELECT MIN(attempt)'))).toHaveLength(1);
  expect(queries.filter(sql => sql === 'SELECT body FROM dale_earlier_buses_parts ORDER BY part')).toHaveLength(1);
});

it('retains tomorrow’s spring-forward service evidence for departures scheduled today', () => {
  const data = structuredClone(ds);
  for (const c of Object.values(data.calendars)) c.days = [true, true, true, true, true, true, true];
  const trip = data.trips.find(t => t.id === 'T1')!;
  trip.times = [600, 3600, 4200]; trip.arrivals = [...trip.times];
  const domain = createEarlierDomain(data);
  const testNow = Date.parse('2027-03-14T04:58:00Z');
  const state = { ...fresh(), coverageStart: testNow - 3600_000, through: testNow };
  const a = sample(0, '07:03', 'T1@20270314'), b = sample(2, '07:43', 'T1@20270314');
  a.observation.observedAt = Date.parse('2027-03-14T04:13:00Z');
  b.observation.observedAt = Date.parse('2027-03-14T04:55:00Z');
  domain.fold(state, { records: [a, b] }, testNow);
  expect(domain.answer(state, query, testNow).items).toMatchObject([
    { stop: { scheduledAt: Date.parse('2027-03-14T04:10:00Z'), evidence: { minutesLate: 3 } } },
  ]);
  expect(domain.answer(state, { ...query, stop: '2' }, testNow).items).toEqual([]);
});

it('reports future evidence and failed writes without punishing an empty queue or advancing the checkpoint', () => {
  const h = harness();
  h.projection.fold(now, () => true);
  expect(h.refusals).toEqual([]);
  h.insert(now + 45_000, []);
  h.projection.fold(now + 30_000, () => true);
  h.crash(true);
  h.projection.fold(now + 60_000, () => true);
  expect(h.refusals).toEqual([{ reason: 'future-batch', at: now + 30_000 }, { reason: 'error', at: now + 60_000 }]);
  expect(h.projection.lastSuccessAt()).toBeUndefined();
  h.crash(false);
  h.projection.fold(now + 90_000, () => true);
  expect(h.projection.lastSuccessAt()).toBe(now + 90_000);
});

it('goes on with a bus the main feed dropped from its second-feed positions (docs/plans/2026-12-28-after-midnight-arrivals.md)', () => {
  const d = createEarlierDomain(ds), id = 'T1@20261104';
  const stopIds = ds.patterns.find(p => p.id === ds.trips.find(t => t.id === 'T1')!.patternId)!.stopIds;
  const place = (i: number, clock: string) => { const s = ds.stops.find(x => x.id === stopIds[i])!; return { tripInstanceId: id, vehicleId: 'PRIVATE-VEHICLE', lat: s.lat, lon: s.lon, observedAt: at(clock) }; };
  const start = { records: [{ observation: place(1, '07:14') }] }, end = place(stopIds.length - 1, '07:44');
  const run = (batch: unknown) => { const state = fresh(); d.fold(state, start, now); d.fold(state, batch, now); return state; };
  const second = run({ records: [], standIns: [null, { ...end, via: 'busdv2' }] });
  expect(d.answer(second, query, now).items[0]).toMatchObject({ portAuthority: { evidence: { kind: 'gps-estimate', at: at('07:44'), minutesLate: 4 } } });
  // The same state as if the main feed had named the place itself, and nothing from rows without their source mark.
  expect(second).toEqual(run({ records: [{ observation: end }] }));
  for (const standIns of [[end], 'x', undefined]) expect(run({ records: [], standIns })).toEqual(run({ records: [] }));
});
