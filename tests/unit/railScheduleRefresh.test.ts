import { describe, expect, it } from 'vitest';
import type { RailSchedule } from '../../src/domain/railSchedule';
import { addDays } from '../../src/domain/time';
// @ts-expect-error The Node build script is plain JavaScript.
import { pickRailSchedule, railRefusal } from '../../scripts/refresh-rail-schedule.mjs';

const today = '20261228';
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
    expect(pickRailSchedule({ next, live, saved }, today)).toEqual({ schedule: next });
    expect(pickRailSchedule({ next, live: undefined, saved }, today)).toEqual({ schedule: next });
  });

  it('stays the published one, not the older saved one, when NJ Transit\'s cannot be used', () => {
    expect(pickRailSchedule({ next: new Error('the download answered 503'), live, saved }, today)).toEqual({ schedule: live, refusal: 'the download answered 503' });
    const early = pickRailSchedule({ next: timetable(100, '20261229', 60), live, saved }, today);
    expect(early.schedule).toBe(live);
    expect(early.refusal).toBe('it runs from 20261229 to 20270226, which leaves out today');
    expect(pickRailSchedule({ next: timetable(100, '20261101', 57), live, saved }, today).schedule).toBe(live);
  });

  it('is the saved one only when the published one is unreadable or over', () => {
    const broken = new Error('missing trips.txt');
    expect(pickRailSchedule({ next: broken, live: undefined, saved }, today).schedule).toBe(saved);
    expect(pickRailSchedule({ next: broken, live: timetable(100, '20261101', 30), saved }, today).schedule).toBe(saved);
    // Both over: the published one is still the newer of the two.
    const over = timetable(100, '20261101', 30);
    expect(pickRailSchedule({ next: broken, live: over, saved: timetable(100, '20261001', 30) }, today).schedule).toBe(over);
  });

  it('never drops to less than half the trains of the same days', () => {
    expect(railRefusal(timetable(50, '20261202', 60), live, today)).toBeUndefined();
    expect(railRefusal(timetable(49, '20261202', 60), live, today)).toBe('it lists 343 trains for the coming week where the last one had 700');
    // Days only one of them has say nothing about a loss.
    expect(railRefusal(timetable(100, '20261228', 60), timetable(100, '20261130', 30), today)).toBeUndefined();
  });
});
