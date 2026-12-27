import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RailSchedule } from '../../src/domain/railSchedule';
import { addDays } from '../../src/domain/time';
// @ts-expect-error The Node build script is plain JavaScript.
import { pickRailSchedule, railRefusal, readLive } from '../../scripts/refresh-rail-schedule.mjs';

/** 10 AM Eastern on Monday, Dec 28, 2026. */
const now = Date.parse('2026-12-28T10:00:00-05:00');
/** A timetable with this many trains on every one of its days. */
function timetable(trains: number, from: string, days: number, sha = 'a'): RailSchedule {
  const dates = Array.from({ length: days }, (_, i) => addDays(from, i));
  return {
    version: 1, source: { name: 'Test Rail', url: 'https://example.test/rail.zip' }, feedStart: from, feedEnd: dates.at(-1)!, sha256: sha.repeat(64),
    stations: [{ name: 'New York Penn Station', lat: 40, lon: -74, stopIds: ['1'] }, { name: 'Home Station', lat: 41, lon: -74, stopIds: ['2'] }],
    services: [{ id: 'daily', dates }],
    trips: Array.from({ length: trains }, (_, i) => ({ line: 'PASC', trainNumber: String(i), headsign: 'Home', service: 0, calls: [[0, 480, 480, 0], [1, 500, 500, 0]] })),
  } as unknown as RailSchedule;
}
const live = timetable(100, '20261202', 60, 'b'), saved = timetable(100, '20261101', 90, 'c');

describe('the train timetable riders get', () => {
  it('is NJ Transit\'s newest when it is good', () => {
    const next = timetable(90, '20261228', 60);
    expect(pickRailSchedule({ next, live, saved }, now)).toEqual({ schedule: next });
    expect(pickRailSchedule({ next, live: undefined, saved }, now)).toEqual({ schedule: next });
  });

  it('stays the published one, not the older saved one, when NJ Transit\'s cannot be used', () => {
    expect(pickRailSchedule({ next: new Error('the download answered 503'), live, saved }, now)).toEqual({ schedule: live, refusal: 'the download answered 503' });
    const early = pickRailSchedule({ next: timetable(100, '20261229', 60), live, saved }, now);
    expect(early.schedule).toBe(live);
    expect(early.refusal).toBe('it runs from 20261229 to 20270226, which leaves out today');
    expect(pickRailSchedule({ next: timetable(100, '20261101', 57), live, saved }, now).schedule).toBe(live);
  });

  it('is the saved one only when the published one is unreadable or over', () => {
    const broken = new Error('missing trips.txt');
    expect(pickRailSchedule({ next: broken, live: undefined, saved }, now).schedule).toBe(saved);
    expect(pickRailSchedule({ next: broken, live: timetable(100, '20261101', 30), saved }, now).schedule).toBe(saved);
    // Both over: the published one is still the newer of the two.
    const over = timetable(100, '20261101', 30);
    expect(pickRailSchedule({ next: broken, live: over, saved: timetable(100, '20261001', 30) }, now).schedule).toBe(over);
  });

  it('never drops to less than half the trains of the same days', () => {
    expect(railRefusal(timetable(50, '20261202', 60), live, now)).toBeUndefined();
    expect(railRefusal(timetable(49, '20261202', 60), live, now)).toBe('it lists 343 trains for the coming week where the last one had 700');
  });

  it('keeps every day of the coming week the last one had', () => {
    expect(railRefusal(timetable(100, '20261202', 27), live, now)).toBe('it runs from 20261202 to 20261228, which leaves out 20261229');
    expect(railRefusal(timetable(100, '20261202', 32), live, now)).toBe('it runs from 20261202 to 20270102, which leaves out 20270103');
    expect(railRefusal(timetable(100, '20261202', 33), live, now)).toBeUndefined();
    // The last one ends sooner still, or is already over: the new one is better either way.
    expect(railRefusal(timetable(100, '20261202', 30), timetable(100, '20261130', 30), now)).toBeUndefined();
    expect(railRefusal(timetable(100, '20261228', 1), timetable(100, '20261127', 31), now)).toBeUndefined();
  });

  it('never loses all the trains of one day', () => {
    const full = timetable(100, '20261202', 60), weekend = ['20270102', '20270103'];
    const next = { ...full, services: full.services.map(service => ({ ...service, dates: service.dates.filter(day => !weekend.includes(day)) })) };
    expect(railRefusal(next, live, now)).toBe('it has no trains on 20270102');
    expect(railRefusal(next, next, now)).toBeUndefined();
  });

  it('is held against the last one\'s final week once that one is over', () => {
    const over = timetable(100, '20261101', 30);
    expect(railRefusal(timetable(3, '20261228', 1), over, now)).toBe('it lists 3 trains for the coming week where the last one had 100');
    expect(railRefusal(timetable(100, '20261228', 60), over, now)).toBeUndefined();
  });

  it('counts a published one this version cannot read as none', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(readLive(undefined)).toBeUndefined();
    expect(readLive(bytes('<html>'))).toBeUndefined();
    expect(readLive(bytes('{"version":0}'))).toBeUndefined();
    expect(readLive(readFileSync('public/data/rail.json'))?.trips.length).toBeGreaterThan(100);
  });

  it('waits until last night\'s trains are done before taking one that starts today', () => {
    const next = timetable(100, '20261228', 60), at = (time: string) => Date.parse(`2026-12-28T${time}:00-05:00`);
    expect(railRefusal(next, live, at('00:30'))).toBe('it runs from 20261228 to 20270225, which leaves out 20261227');
    expect(railRefusal(next, live, at('03:59'))).toBeDefined();
    expect(railRefusal(next, live, at('04:00'))).toBeUndefined();
    // Nothing to protect once the last one is over.
    expect(railRefusal(next, timetable(100, '20261127', 31), at('00:30'))).toBeUndefined();
  });
});
