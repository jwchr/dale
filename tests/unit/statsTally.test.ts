import { expect, it } from 'vitest';
import { compileCountyShapes, type CountyShapes } from '../../worker/county-shapes';
import { addGap, createStatsTally, STATS_CLOCK_SKEW_MS } from '../../worker/stats-tally';
import { STATS_GAP_MS, STATS_MAX_GAPS, type StatsGap } from '../../src/domain/stats';
import { bus, giveAnswer } from '../helpers/stats';

const at = (time: string) => Date.parse('2026-12-07T' + time + '-05:00');
const square = (x: number, y: number, side: number): [number, number][] =>
  [[x, y], [x + side, y], [x + side, y + side], [x, y + side]];
const counties: CountyShapes = [
  { name: 'Bergen', rings: [square(0.099, -0.001, 0.003)] },
  { name: 'Morris', rings: [square(0.12, -0.001, 0.005), square(0.121, 0, 0.001)] },
];

it('counts distinct IDs in each clock hour and retains the first highest single-answer peak', () => {
  const start = at('07:59:00'), tally = createStatsTally({ now: start });
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('1'), bus('2')]), start);
  tally.addVehicleAnswer(giveAnswer([bus('2'), bus('3')]), start + 30_000);
  tally.addVehicleAnswer(giveAnswer([bus('1', 0.1, 0, '57')]), start + 60_000);
  tally.addVehicleAnswer(giveAnswer([bus('8')]), start + 60_000); // replay
  const snapshot = tally.snapshot(start + 60_000);
  expect(snapshot.regions.nj).toMatchObject({ now: 1, peak: { count: 2, at: start } });
  expect(snapshot.regions.nj?.hourly.slice(4, 7)).toEqual([3, 1, null]);
  expect(snapshot.lines['165']).toEqual({ now: 0, firstSeenAt: start, lastSeenAt: start + 30_000 });
  expect([snapshot.regions.north, snapshot.regions.bergen]).toEqual([null, null]);
});

it('uses the coverage rail rule and skips absent, invalid and out-of-range fixes', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  tally.addVehicleAnswer(giveAnswer([
    bus('1'), bus('2', 0, 0), bus('3', 181), bus('4', 0, -91), bus('5', NaN),
    bus('rail-6', 0.1, 0, 'RL'), bus('7', 0.1, 0, '165T'), bus('bus-8', 0.1, 0, '163'),
    { VehicleLat: 1, VehicleLong: 1 }, { VehicleID: '9' },
  ]), start);
  expect(tally.snapshot(start).regions.nj?.now).toBe(3);
  expect(tally.snapshot(start).regions.lines?.now).toBe(2);
  expect(tally.addVehicleAnswer(new TextEncoder().encode('{"error":"synthetic"}'), start + 30_000)).toBe(false);
  expect(tally.addVehicleAnswer(giveAnswer([{ error: 'synthetic' }]), start + 30_000)).toBe(false);
  expect(tally.snapshot(start + 30_000).sourceAt).toBe(start);
  tally.addVehicleAnswer(giveAnswer([]), start + 60_000);
  expect(tally.snapshot(start + 60_000).regions.nj).toMatchObject({ now: 0 });
});

it('uses bbox and ray casting for county membership, counts lines regardless of county, and calls Passaic and Union but not Morris North Jersey (D142)', () => {
  const countyAt = compileCountyShapes(counties);
  expect([countyAt(0.1, 0), countyAt(0.124, 0), countyAt(0.1215, 0.0005), countyAt(0.2, 0)])
    .toEqual(['bergen', 'morris', undefined, undefined]);
  const start = at('08:00:00'), tally = createStatsTally({ now: start, counties });
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('2', 0.124, 0, '57'), bus('3', 0.2, 0, '163')]), start);
  const count = ({ regions }: ReturnType<typeof tally.snapshot>) => [regions.nj?.now, regions.north?.now, regions.bergen?.now, regions.lines?.now];
  expect(count(tally.snapshot(start))).toEqual([3, 1, 1, 2]);
  for (const name of ['Passaic', 'Union']) {
    const other = createStatsTally({ now: start, counties: counties.map(county => county.name === 'Morris' ? { ...county, name } : county) });
    other.addVehicleAnswer(giveAnswer([bus('1'), bus('2', 0.124, 0, '57'), bus('3', 0.2, 0, '163')]), start);
    expect(count(other.snapshot(start)), name).toEqual([3, 2, 1, 2]);
  }
});

it('uses a 3 AM boundary and records whole-day distinct counts, peak and miles immutably', () => {
  const start = at('02:59:00'), tally = createStatsTally({ now: start, counties });
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('2')]), start);
  tally.addVehicleAnswer(giveAnswer([bus('2'), bus('3')]), start + 30_000);
  tally.addVehicleAnswer(giveAnswer([bus('1')]), start + 60_000);
  expect(tally.snapshot(start + 60_000)).toMatchObject({ serviceDay: '2026-12-07', since: '2026-12-06' });
  const totals = { peak: 2, peakAt: start, miles: 0, distinct: 3 };
  // The tally started mid-day, so the missing first part of the day makes it partial.
  expect(tally.finishedDays()).toEqual([{ date: '2026-12-06', partial: true, milesPartial: false,
    regions: { nj: totals, north: totals, bergen: totals, lines: totals } }]);
});

it('leaves spring’s skipped 2 AM hour unobserved and rolls at the first 3 AM', () => {
  const start = Date.parse('2026-03-08T06:59:00Z');
  const tally = createStatsTally({ now: start });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), start);
  expect(tally.snapshot(start)).toMatchObject({ serviceDay: '2026-03-07' });
  expect(tally.snapshot(start).regions.nj?.hourly.slice(22)).toEqual([1, null]);
  tally.addVehicleAnswer(giveAnswer([bus('2')]), start + 60_000);
  expect(tally.snapshot(start + 60_000)).toMatchObject({ serviceDay: '2026-03-08' });
  expect(tally.snapshot(start + 60_000).regions.nj?.hourly[0]).toBe(1);
});

it('unions both fall 1 AM hours and waits until Eastern 3 AM to roll', () => {
  const start = Date.parse('2026-11-01T05:30:00Z');
  const tally = createStatsTally({ now: start });
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('2')]), start);
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('3')]), start + 3600_000);
  expect(tally.snapshot(start + 3600_000).regions.nj?.hourly[22]).toBe(3);
  tally.addVehicleAnswer(giveAnswer([bus('4')]), Date.parse('2026-11-01T07:59:00Z'));
  expect(tally.finishedDays()).toHaveLength(0);
  tally.addVehicleAnswer(giveAnswer([bus('5')]), Date.parse('2026-11-01T08:00:00Z'));
  expect(tally.finishedDays()[0]?.regions.nj?.distinct).toBe(4);
});

it.each([
  [9, 60, 0], [10, 60, 1], [180, 60, 1], [181, 60, 0], [180, 100.1, 0], [180, 99.9, 1], [10, 1000, 0],
])('measures %s-second %s-mph equatorial movement only inside the gap and speed limits', (seconds, mph, accepted) => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  // Independent oracle: at the equator one full turn is 40,030 km (mean-radius sphere).
  const segmentMiles = mph * seconds / 3600;
  const delta = segmentMiles * 1.609344 / 40_030 * 360;
  for (let index = 0; index < 30; index++) {
    const time = start + index * seconds * 1000;
    tally.addVehicleAnswer(giveAnswer([bus('1', 0.1 + index * delta)]), time);
  }
  expect(tally.snapshot(start + 30 * seconds * 1000).regions.nj?.miles).toBe(Math.round(29 * segmentMiles * accepted));
});

it.each([
  [0.75, expect.closeTo(0.75, 2)],
  [1, 0],
])('counts the accepted miles for a %s-mile step in 30 seconds', (miles, expected) => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  // Use the equatorial circumference and read the unrounded checkpoint total.
  const delta = miles * 1.609344 / 40_030 * 360;
  tally.addVehicleAnswer(giveAnswer([bus('1', 0.1)]), start);
  tally.addVehicleAnswer(giveAnswer([bus('1', 0.1 + delta)]), start + 30_000);
  expect(JSON.parse(tally.serialize()).private.nj.miles).toEqual(expected);
});

it('credits the newer fix’s county and route and keeps coordinates out of the public part of the checkpoint', () => {
  const start = at('02:59:30'), end = start + 120_000;
  const tally = createStatsTally({ now: start, counties });
  const crossing: CountyShapes = [{ name: 'Bergen', rings: [square(0.109, -0.01, 0.02)] }];
  const t = createStatsTally({ now: start, counties: crossing });
  for (const reducer of [tally, t]) {
    reducer.addVehicleAnswer(giveAnswer([bus('1', 0.100123, 0, '57')]), start);
    reducer.addVehicleAnswer(giveAnswer([bus('1', 0.110456, 0, '163')]), end);
  }
  expect(t.finishedDays()[0]?.regions.bergen?.miles).toBe(0);
  expect(t.snapshot(end).regions.bergen?.miles).toBe(1);
  expect(t.snapshot(end).regions.lines?.miles).toBe(1);
  const saved = t.serialize(), restored = createStatsTally({ now: end, counties: crossing });
  expect(JSON.stringify(JSON.parse(saved).public)).not.toMatch(/0\.100123|0\.110456|"(?:lat|lon)"/);
  expect(restored.restore(saved)).toBe(true);
  expect(restored.snapshot(end)).toEqual(t.snapshot(end));
  expect(restored.finishedDays()).toEqual(t.finishedDays());
  expect(restored.restore('{}')).toBe(false);
  restored.addVehicleAnswer(giveAnswer([bus('1', 0.111, 0, '163'), bus('2', 0.11)]), end + 30_000);
  expect(restored.snapshot(end + 30_000).regions.nj?.hourly[0]).toBe(2);
});

it('counts one bus seen in two hours once for the whole day', () => {
  const tally = createStatsTally({ now: at('03:00:00') });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), at('08:59:30'));
  tally.addVehicleAnswer(giveAnswer([bus('1'), bus('2')]), at('09:00:30'));
  expect(tally.snapshot(at('09:00:30')).regions.nj?.hourly.slice(5, 7)).toEqual([1, 2]);
  tally.addVehicleAnswer(giveAnswer([]), Date.parse('2026-12-08T03:00:00-05:00'));
  expect(tally.finishedDays()[0]?.regions.nj?.distinct).toBe(2);
});

it('merges touching gaps and, past the cap, merges the two closest so no missing time is hidden', () => {
  const gaps: StatsGap[] = [];
  addGap(gaps, { from: 0, to: 10 }); addGap(gaps, { from: 10, to: 20 }); addGap(gaps, { from: 30, to: 40 });
  expect(gaps).toEqual([{ from: 0, to: 20 }, { from: 30, to: 40 }]);
  const many: StatsGap[] = [];
  // Spacing grows each time except one 1 ms pause between gaps 7 and 8, the closest pair.
  for (let i = 0; i <= STATS_MAX_GAPS; i++) {
    const from = i * 1000 + (i >= 8 ? -499 : 0) + i * i;
    addGap(many, { from, to: from + 500 });
  }
  expect(many).toHaveLength(STATS_MAX_GAPS);
  expect(many[7]).toEqual({ from: 7000 + 49, to: 8000 - 499 + 64 + 500 });
  expect(many[0]!.from).toBe(0);
  expect(many[STATS_MAX_GAPS - 1]!.to).toBe(STATS_MAX_GAPS * 1000 - 499 + STATS_MAX_GAPS ** 2 + 500);
});

it('records missing GPS at the start, inside and at the end of a day, and carries the gap past 3 AM', () => {
  const tally = createStatsTally({ now: at('03:00:00') });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), at('03:05:00'));
  tally.addVehicleAnswer(giveAnswer([bus('1')]), at('03:05:00') + STATS_GAP_MS);
  tally.addVehicleAnswer(giveAnswer([bus('1')]), at('03:05:00') + 2 * STATS_GAP_MS + 1);
  expect(tally.snapshot(at('03:10:00')).gaps).toEqual([
    { from: at('03:00:00'), to: at('03:05:00') },
    { from: at('03:05:00') + STATS_GAP_MS, to: at('03:05:00') + 2 * STATS_GAP_MS + 1 },
  ]);
  const late = Date.parse('2026-12-08T02:57:00-05:00'), next = Date.parse('2026-12-08T03:00:30-05:00');
  tally.addVehicleAnswer(giveAnswer([bus('1')]), late);
  tally.addVehicleAnswer(giveAnswer([bus('1')]), next);
  expect(tally.finishedDays().map(day => [day.date, day.partial])).toEqual([['2026-12-07', true]]);
  // The whole outage was longer than two minutes, so the first 30 seconds of the new day are missing too.
  expect(tally.snapshot(next).gaps).toEqual([{ from: next - 30_000, to: next }]);
});

it('keeps a day with an answer at least every two minutes complete, and a missing tail makes it partial', () => {
  const end = Date.parse('2026-12-08T03:00:00-05:00');
  const run = (lastAt: number) => {
    const tally = createStatsTally({ now: at('03:00:00') });
    for (let t = at('03:00:00'); t <= lastAt; t += STATS_GAP_MS) tally.addVehicleAnswer(giveAnswer([bus('1')]), t);
    tally.addVehicleAnswer(giveAnswer([bus('1')]), end);
    return tally.finishedDays()[0]?.partial;
  };
  expect(run(end - STATS_GAP_MS)).toBe(false);
  expect(run(end - 3 * STATS_GAP_MS)).toBe(true);
});

it('tests the whole gap before clipping it to each side of 3 AM', () => {
  const first = Date.parse('2026-12-06T03:00:00-05:00'), boundary = at('03:00:00');
  const answer = giveAnswer([bus('1')]);
  const oldDay = createStatsTally({ now: first });
  for (let t = first; t < boundary; t += STATS_GAP_MS) oldDay.addVehicleAnswer(answer, t);
  oldDay.addVehicleAnswer(answer, at('02:59:00'));
  expect(oldDay.snapshot(at('02:59:00')).gaps).toEqual([]);

  for (const time of ['03:01:30', '03:01:00', '03:00:30']) {
    const next = at(time), gap = time === '03:01:30';
    const tally = oldDay.fork();
    tally.addVehicleAnswer(answer, next);
    expect(tally.finishedDays()).toMatchObject([{ date: '2026-12-06', partial: gap, milesPartial: false }]);
    expect(tally.snapshot(next)).toMatchObject({ serviceDay: '2026-12-07', milesRestartAt: null,
      gaps: gap ? [{ from: boundary, to: next }] : [] });
  }
});

it('restores missing-GPS gaps and the partial flag, and refuses a saved day without that flag', () => {
  const tally = createStatsTally({ now: at('03:00:00') });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), Date.parse('2026-12-06T09:00:00-05:00'));
  tally.addVehicleAnswer(giveAnswer([bus('1')]), at('04:00:00'));
  const saved = tally.serialize(), restored = createStatsTally({ now: at('04:00:00') });
  expect(restored.restore(saved)).toBe(true);
  expect(restored.snapshot(at('04:00:00')).gaps).toEqual([{ from: at('03:00:00'), to: at('04:00:00') }]);
  expect(restored.finishedDays()).toEqual([expect.objectContaining({ date: '2026-12-06', partial: true })]);
  const parsed = JSON.parse(saved);
  delete parsed.pending[0].partial;
  expect(createStatsTally({ now: at('04:00:00') }).restore(JSON.stringify(parsed))).toBe(false);
});

/** A checkpoint as saved before bus places were kept in it. */
function withoutPlaces(saved: string) {
  const old = JSON.parse(saved);
  delete old.fixes;
  return JSON.stringify(old);
}

it('keeps counting miles across a restart, and marks a miles restart only for a save without bus places', () => {
  const start = at('03:00:00'), end = start + STATS_GAP_MS;
  const first = createStatsTally({ now: start });
  first.addVehicleAnswer(giveAnswer([bus('1', 0.100123, 0, '57')]), start);
  const resumed = createStatsTally({ now: end }), legacy = createStatsTally({ now: end });
  expect(resumed.restore(first.serialize())).toBe(true);
  expect(legacy.restore(withoutPlaces(first.serialize()))).toBe(true);
  for (const tally of [resumed, legacy]) tally.addVehicleAnswer(giveAnswer([bus('1', 0.110456, 0, '57')]), end);
  expect(resumed.snapshot(end)).toMatchObject({ milesRestartAt: null, gaps: [], regions: { nj: { miles: 1 } } });
  expect(legacy.snapshot(end)).toMatchObject({ milesRestartAt: end, gaps: [], regions: { nj: { miles: 0 } } });
  const bad = JSON.parse(first.serialize());
  bad.fixes = [['1', 91, 0, start], ['1', 0.1, 0, end + 1], 'x', ['', 0.1, 0, start]];
  const guarded = createStatsTally({ now: end });
  expect(guarded.restore(JSON.stringify(bad))).toBe(true);
  guarded.addVehicleAnswer(giveAnswer([bus('1', 0.110456, 0, '57')]), end);
  expect(guarded.snapshot(end).regions.nj?.miles).toBe(0);
});

it.each([STATS_GAP_MS, STATS_GAP_MS + 1])('distinguishes a %s ms restart from missing GPS for the finished day', span => {
  const start = at('03:00:00');
  const end = Date.parse('2026-12-08T03:00:00-05:00');
  const first = createStatsTally({ now: start }), resumed = createStatsTally({ now: start + span });
  const answer = giveAnswer([bus('1')]);
  first.addVehicleAnswer(answer, start);
  expect(resumed.restore(withoutPlaces(first.serialize()))).toBe(true);
  resumed.addVehicleAnswer(answer, start + span);
  const short = span === STATS_GAP_MS;
  expect(resumed.snapshot(start + span)).toMatchObject({ milesRestartAt: short ? start + span : null,
    gaps: short ? [] : [{ from: start, to: start + span }], regions: { nj: { now: 1, miles: 0 } } });
  for (let t = start + span + STATS_GAP_MS; t < end; t += STATS_GAP_MS) resumed.addVehicleAnswer(answer, t);
  resumed.addVehicleAnswer(answer, end);
  expect(resumed.finishedDays()).toMatchObject([{ date: '2026-12-07', partial: !short, milesPartial: short }]);
  expect(resumed.snapshot(end)).toMatchObject({ milesRestartAt: null, gaps: [] });
});

it('clips a long restart across 3 AM to each day and keeps an earlier legacy pending row', () => {
  const start = at('03:00:00');
  const boundary = Date.parse('2026-12-08T03:00:00-05:00');
  const first = createStatsTally({ now: start }), resumed = createStatsTally({ now: boundary + 180_000 });
  const answer = giveAnswer([bus('1')]);
  first.addVehicleAnswer(answer, start - 30_000);
  for (let t = start; t < boundary - 120_000; t += STATS_GAP_MS) first.addVehicleAnswer(answer, t);
  const last = boundary - 180_000;
  first.addVehicleAnswer(answer, last);
  expect(first.snapshot(last).gaps).toEqual([]);
  const legacy = JSON.parse(first.serialize());
  delete legacy.public.milesRestartAt;
  delete legacy.pending[0].milesPartial;
  expect(resumed.restore(JSON.stringify(legacy))).toBe(true);
  resumed.addVehicleAnswer(answer, boundary + 180_000);
  expect(resumed.finishedDays()).toMatchObject([
    { date: '2026-12-06', partial: true, milesPartial: false },
    { date: '2026-12-07', partial: true, milesPartial: false },
  ]);
  expect(resumed.snapshot(boundary + 180_000)).toMatchObject({ serviceDay: '2026-12-08', milesRestartAt: null,
    gaps: [{ from: boundary, to: boundary + 180_000 }] });
});

it('marks a short restart across 3 AM only on the new service day', () => {
  const atBoundary = at('03:00:00'), start = atBoundary - 30_000, next = atBoundary + 30_000;
  const first = createStatsTally({ now: start }), resumed = createStatsTally({ now: next });
  const answer = giveAnswer([bus('1')]);
  first.addVehicleAnswer(answer, start);
  expect(resumed.restore(withoutPlaces(first.serialize()))).toBe(true);
  resumed.addVehicleAnswer(answer, next);
  expect(resumed.finishedDays()).toMatchObject([{ date: '2026-12-06', milesPartial: false }]);
  expect(resumed.snapshot(next)).toMatchObject({ serviceDay: '2026-12-07', gaps: [], milesRestartAt: next });
});

it('records each whole service day with no GPS answer as a partial day without totals, at most a month of them', () => {
  const start = Date.parse('2026-12-06T22:00:00-05:00'), tally = createStatsTally({ now: start, counties });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), start);
  tally.addVehicleAnswer(giveAnswer([bus('1')]), Date.parse('2026-12-08T04:00:00-05:00'));
  const none = { nj: null, north: null, bergen: null, lines: null };
  expect(tally.finishedDays().map(row => row.date)).toEqual(['2026-12-06', '2026-12-07']);
  expect(tally.finishedDays()[1]).toEqual({ date: '2026-12-07', partial: true, milesPartial: true, regions: none });
  // A restored checkpoint keeps the no-GPS day.
  const copy = createStatsTally({ now: Date.parse('2026-12-08T04:01:00-05:00'), counties });
  expect(copy.restore(tally.serialize())).toBe(true);
  expect(copy.finishedDays()[1]).toEqual({ date: '2026-12-07', partial: true, milesPartial: true, regions: none });

  const long = createStatsTally({ now: start, counties });
  long.addVehicleAnswer(giveAnswer([bus('1')]), start);
  long.addVehicleAnswer(giveAnswer([bus('1')]), Date.parse('2027-02-15T12:00:00-05:00'));
  const dates = long.finishedDays().map(row => row.date);
  expect(dates).toHaveLength(32);
  expect(dates.slice(0, 2)).toEqual(['2026-12-06', '2027-01-15']);
  expect(dates.at(-1)).toBe('2027-02-14');
});

it('restores a tally saved a little after the current clock, but not one far ahead of it', () => {
  const start = at('10:00:00'), tally = createStatsTally({ now: start, counties });
  tally.addVehicleAnswer(giveAnswer([bus('1')]), start);
  expect(createStatsTally({ now: start - 10 * 60_000, counties }).restore(tally.serialize())).toBe(true);
  expect(createStatsTally({ now: start - STATS_CLOCK_SKEW_MS - 1, counties }).restore(tally.serialize())).toBe(false);
});

it('reads a report time only from rows Dale built itself', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  const seen = (now: number) => tally.fleet(now)?.vehicles.map(v => [v.kind, v.route, v.lon, v.at]);
  // NJ Transit's own list with a field of that name, in seconds: never read, so the map is not emptied.
  tally.addVehicleAnswer(giveAnswer([{ ...bus('1'), reportedAt: start / 1000 }]), start);
  expect(seen(start)).toEqual([['bus', '165', 0.1, start]]);
  tally.addVehicleRows([{ ...bus('1', 0.101), reportedAt: start / 1000 }], start + 30_000);
  expect(seen(start + 30_000)).toEqual([['bus', '165', 0.101, start + 30_000]]);
  // Even from Dale's own rows, a time far older than the answer is no report at all.
  tally.addVehicleRows([{ ...bus('1', 0.2), reportedAt: start / 1000 }], start + 60_000, true);
  expect(seen(start + 60_000)).toEqual([['bus', '165', 0.101, start + 30_000]]);
  expect(tally.snapshot(start + 60_000).regions.nj?.now).toBe(0);
});

it('times main-feed distance report to report, and names the feed the fleet came from', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  const reported = (lon: number, seenAt: number) => [{ ...bus('1', lon), reportedAt: seenAt }];
  tally.addVehicleRows([bus('1')], start);
  expect(tally.fleet(start)?.source).toBe('NJ Transit BUSDV2');
  tally.addVehicleRows(reported(0.1, start + 20_000), start + 90_000, true);
  // 1.38 miles between two reports 30 seconds apart is no bus, however late the answers came.
  tally.addVehicleRows(reported(0.12, start + 50_000), start + 120_000, true);
  expect(tally.snapshot(start + 120_000).regions.nj?.miles).toBe(0);
  expect(tally.fleet(start + 120_000)?.source).toBe('NJ Transit');
  const again = createStatsTally({ now: start + 120_000 });
  expect(again.restore(tally.serialize())).toBe(true);
  expect(again.fleet2(start + 120_000)?.sources.bus?.source).toBe('NJ Transit');
  // 0.69 miles in the next minute is one.
  again.addVehicleRows(reported(0.13, start + 110_000), start + 150_000, true);
  expect(again.snapshot(start + 150_000).regions.nj?.miles).toBe(1);
  again.addVehicleRows([bus('1', 0.13)], start + 180_000);
  expect(again.fleet(start + 180_000)?.source).toBe('NJ Transit BUSDV2');
});

it('keeps the miles and the honest times when the main feed takes over from the list, and back', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  const reported = (lon: number, seenAt: number) => [{ ...bus('1', lon), reportedAt: seenAt }];
  const miles = (t: ReturnType<typeof createStatsTally>, now: number) => JSON.parse(t.serialize()).private.nj.miles as number;
  tally.addVehicleRows([bus('1', 0.1)], start);
  // The list's place carries its answer's time. The next report was made 5 seconds after it, yet the bus drove for the
  // 30 seconds between the two answers: 0.2 miles, not a jump and not too close to count.
  tally.addVehicleRows(reported(0.103, start + 5_000), start + 30_000, true);
  expect(miles(tally, start + 30_000)).toBeCloseTo(0.207, 2);
  // A line was last seen when its bus reported, not when the answer came.
  expect(tally.snapshot(start + 30_000).lines['165']).toEqual({ now: 1, firstSeenAt: start, lastSeenAt: start + 5_000 });
  // Report to report from here, through a restart too: 1.4 miles in 30 seconds is still a jump, though its answer came 90 seconds later.
  const again = createStatsTally({ now: start + 30_000 });
  expect(again.restore(tally.serialize())).toBe(true);
  again.addVehicleRows(reported(0.123, start + 35_000), start + 120_000, true);
  expect(miles(again, start + 120_000)).toBeCloseTo(0.207, 2);
  // The list comes back: the stretch since the last report counts once.
  tally.addVehicleRows([bus('1', 0.106)], start + 60_000);
  tally.addVehicleRows([bus('1', 0.106)], start + 90_000);
  expect(miles(tally, start + 90_000)).toBeCloseTo(0.415, 2);
});

it('gives a stale report no extra driving time after the list', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  tally.addVehicleRows([bus('1', 0.1)], start);
  // Two minutes later, after missed answers, the main feed names a report made 5 seconds after the list's: 3 miles is a jump.
  tally.addVehicleRows([{ ...bus('1', 0.1435), reportedAt: start + 5_000 }], start + 120_000, true);
  expect(tally.snapshot(start + 120_000).regions.nj?.miles).toBe(0);
});

it('times places saved from the main feed before they were marked as its own report to report', () => {
  const start = at('08:00:30'), tally = createStatsTally({ now: start });
  tally.addVehicleRows([{ ...bus('1', 0.1), reportedAt: start - 25_000 }], start, true);
  const saved = JSON.parse(tally.serialize());
  saved.fixes = saved.fixes.map((row: unknown[]) => row.slice(0, 5));
  const again = createStatsTally({ now: start });
  expect(again.restore(JSON.stringify(saved))).toBe(true);
  // 1.4 miles in the 30 seconds between the two reports is a jump, whenever the answers came.
  again.addVehicleRows([{ ...bus('1', 0.1203), reportedAt: start + 5_000 }], start + 30_000, true);
  expect(again.snapshot(start + 30_000).regions.nj?.miles).toBe(0);
});

it('never says a line was last seen before it was first seen, or before its day began', () => {
  const start = at('03:00:30'), tally = createStatsTally({ now: start });
  const reported = (id: string, seenAt: number) => ({ ...bus(id), reportedAt: seenAt });
  tally.addVehicleRows([reported('1', start - 10_000), reported('2', start - 60_000)], start, true);
  expect(tally.snapshot(start).lines['165']).toEqual({ now: 2, firstSeenAt: at('03:00:00'), lastSeenAt: start - 10_000 });
  tally.addVehicleRows([reported('1', start - 20_000)], start + 30_000, true);
  expect(tally.snapshot(start + 30_000).lines['165']).toMatchObject({ lastSeenAt: start - 10_000 });
  expect(createStatsTally({ now: start + 30_000 }).restore(tally.serialize())).toBe(true);
});

it('keeps a light rail car a light rail car when its report names no line', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  tally.addVehicleRows([bus('car-1', 0.1, 0, 'RL'), bus('7')], start);
  tally.addVehicleRows([{ ...bus('car-1', 0.101, 0, ''), reportedAt: start + 20_000 }, { ...bus('7'), reportedAt: start + 20_000 }], start + 30_000, true);
  expect(tally.fleet(start + 30_000)?.vehicles.map(v => [v.kind, v.route, v.lon]).sort()).toEqual([['bus', '165', 0.1], ['lightrail', 'RL', 0.101]]);
  expect(tally.snapshot(start + 30_000).regions.nj?.now).toBe(1);
});

it('a copy of the count still says which feed it came from', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  tally.addVehicleRows([{ ...bus('1'), reportedAt: start - 5_000 }], start, true);
  expect(tally.fork().fleet(start)?.source).toBe('NJ Transit');
});

it('keeps a light rail car at its newer place, and a bus on its route through a report that names none', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  const seen = (now: number) => tally.fleet(now)?.vehicles.map(v => [v.kind, v.route, v.lon, v.at]);
  tally.addVehicleRows([bus('car-1', 0.1, 0, 'RL'), bus('7', 0.1)], start);
  tally.addVehicleRows([{ ...bus('car-1', 0.09, 0, 'RL'), reportedAt: start - 40_000 }, { ...bus('car-1', 0.08, 0, 'RL'), reportedAt: start + 10_000 },
    { ...bus('7', 0.101, 0, ''), reportedAt: start + 20_000 }], start + 30_000, true);
  expect(seen(start + 30_000)?.sort()).toEqual([['bus', '165', 0.101, start + 20_000], ['lightrail', 'RL', 0.08, start + 10_000]]);
  // Two rows for one car in one answer: the first still stands.
  tally.addVehicleRows([bus('car-1', 0.07, 0, 'RL'), bus('car-1', 0.06, 0, 'RL')], start + 60_000);
  expect(seen(start + 60_000)?.sort()).toEqual([['bus', '165', 0.101, start + 20_000], ['lightrail', 'RL', 0.07, start + 60_000]]);
  // The list itself naming no route still takes the bus off the map.
  tally.addVehicleRows([bus('7', 0.102, 0, '')], start + 90_000);
  expect(seen(start + 90_000)).toEqual([['lightrail', 'RL', 0.07, start + 60_000]]);
});

it('keeps a report\'s own time, and never swaps a place for an older one', () => {
  const start = at('08:00:00'), tally = createStatsTally({ now: start });
  const listed = (lon: number) => ({ ...bus('1', lon) }), reported = (lon: number, seenAt: number) => ({ ...bus('1', lon), reportedAt: seenAt });
  const seen = (now: number) => tally.fleet(now)?.vehicles.map(v => [v.lon, v.at]);
  tally.addVehicleRows([listed(0.1)], start);
  // The main feed still names a report from before the list's answer: the bus stays where the list had it.
  tally.addVehicleRows([reported(0.09, start - 40_000)], start + 30_000, true);
  expect(seen(start + 30_000)).toEqual([[0.1, start]]);
  tally.addVehicleRows([reported(0.105, start + 40_000)], start + 60_000, true);
  expect(seen(start + 60_000)).toEqual([[0.105, start + 40_000]]);
  // It leaves the map two minutes after its own report, not after the answer.
  expect(seen(start + 145_000)).toEqual([[0.105, start + 40_000]]);
  expect(seen(start + 161_000)).toEqual([]);
  // A report time ahead of its answer counts as the answer's own.
  tally.addVehicleRows([reported(0.11, start + 95_000)], start + 90_000, true);
  expect(seen(start + 90_000)).toEqual([[0.11, start + 90_000]]);
  // A report time that is no whole number of milliseconds is not one: the answer's time stands, and the saved tally stays readable.
  for (const bad of [NaN, -5, 1.5, Infinity, '1798400000000']) {
    const other = createStatsTally({ now: start });
    other.addVehicleRows([{ ...bus('1'), reportedAt: bad }], start, true);
    expect(other.fleet(start)?.vehicles.map(v => v.at)).toEqual([start]);
    const again = createStatsTally({ now: start });
    expect(again.restore(other.serialize())).toBe(true);
    expect(again.snapshot(start).regions.nj?.now).toBe(1);
  }
  // 0.01 degree of longitude on the equator, once.
  expect(tally.snapshot(start + 90_000).regions.nj).toMatchObject({ now: 1, miles: 1 });
});
