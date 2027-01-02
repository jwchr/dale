import { describe, expect, it } from 'vitest';
import type { ArrivalEvent } from '../../src/domain/arrivalConfidence';
import { parseStats, TERMINAL_MIN_TRIPS, type AvailableStats } from '../../src/domain/stats';
import { addDays, serviceTimeToInstant } from '../../src/domain/time';
import type { Dataset } from '../../src/domain/types';
import { ArrivalConfidence } from '../../worker/arrival-confidence';
import { partOf, terminalStats } from '../../worker/terminal-stats';
import { harness } from '../helpers/arrivalHistory';
import { liveDataset } from '../helpers/liveBus';
import { statsSample } from '../helpers/stats';

// Synthetic only. The sample's stop 3 is Port Authority; its one pattern is made to run toward New York here.
const NY = 'America/New_York', yes = () => true, clear = () => 'clear' as const;
const ds: Dataset = structuredClone(liveDataset);
for (const pattern of ds.patterns) pattern.directionId = 1;
/** Wednesday, December 16, 2026, noon: Tuesday the 15th is the newest finished day, and November 18 the first of 28. */
const NOW = Date.parse('2026-12-16T12:00:00-05:00');
const event = (serviceDate: string, minute: number, late: number, more: Partial<ArrivalEvent['key']> = {}): ArrivalEvent => ({
  key: { route: '165', direction: 1, stopId: '3', schedMinute: minute, dayType: 'weekday', ...more }, serviceDate, delaySeconds: Math.round(late * 60), serviceId: 'WK', schedSecond: 0,
  how: 'terminal', arrivedAt: serviceTimeToInstant(serviceDate, minute * 60 + Math.round(late * 60), NY) });
/** Ten weekdays with no holiday near them. */
const DAYS = ['20261201', '20261202', '20261203', '20261204', '20261207', '20261208', '20261209', '20261210', '20261214', '20261215'];
function store(events: ArrivalEvent[]) {
  const h = harness(), confidence = new ArrivalConfidence(h.storage, ds, 'ctx');
  expect(confidence.apply(events, NOW, yes)).toMatchObject({ dayArrivals: events.length });
  return confidence;
}
const morning = DAYS.flatMap(day => [event(day, 480, 12), event(day, 510, 14.5), event(day, 540, 40)]);

describe('how late buses reach Port Authority', () => {
  it('gives the middle bus of each part of the day, and nothing for a part with too few', () => {
    const evening = DAYS.slice(0, 9).flatMap(day => [event(day, 1020, 17), event(day, 1080, 17)]); // 18 trips
    const noon = DAYS.flatMap(day => [event(day, 720, -2), event(day, 750, -2.4)]);
    const found = store([...morning, ...evening, ...noon]).terminalStats(NOW, clear)!;
    expect(found).toMatchObject({ from: '2026-12-01', to: '2026-12-15', days: 10 });
    expect(found.routes['165']).toEqual({ morning: { trips: 30, usual: 15 }, evening: null, other: { trips: 20, usual: -2 } });
    expect(found.routes['163']).toEqual({ morning: null, evening: null, other: null });
    expect(TERMINAL_MIN_TRIPS).toBe(20);
  });
  it('leaves out weekends, holidays, other stops, the way out, today and days too long ago', () => {
    const many = (day: string, more = {}) => Array.from({ length: 30 }, (_, i) => event(day, 361 + i, 55, more));
    const found = store([...morning, ...many('20261205', { dayType: 'saturday' }), ...many('20261126'), ...many('20261127'), ...many('20261216'), ...many('20261117'),
      ...many('20261210', { stopId: '2' }), ...many('20261210', { direction: 0 })]).terminalStats(NOW, clear)!;
    expect(found).toMatchObject({ from: '2026-12-01', to: '2026-12-15', days: 10 });
    expect(found.routes['165'].morning).toEqual({ trips: 30, usual: 15 });
    // The check can fail: one counted day of very late buses moves the number. Of those 60 the two middle buses were 40 and 55 minutes late:
    // the figure is halfway between them (47.5, shown as 48), not the earlier one.
    expect(store([...morning, ...many('20261211')]).terminalStats(NOW, clear)!.routes['165'].morning).toEqual({ trips: 60, usual: 48 });
  });
  it('leaves out a day with a storm or flood warning, and a day whose weather is not known, as the usual range does', () => {
    const many = (day: string) => Array.from({ length: 30 }, (_, i) => event(day, 361 + i, 55)), history = store([...morning, ...many('20261211')]);
    for (const weather of ['left_out', 'unknown'] as const) {
      const found = history.terminalStats(NOW, day => day === '20261211' ? weather : 'clear')!;
      expect(found.routes['165'].morning).toEqual({ trips: 30, usual: 15 });
      expect(found.days).toBe(10);
    }
    // The check can fail: counted as a clear day, its very late buses move the number and the day count.
    expect(history.terminalStats(NOW, clear)).toMatchObject({ days: 11, routes: { 165: { morning: { trips: 60, usual: 48 } } } });
  });
  it('counts yesterday only once its last buses are in', () => {
    const at = (time: string) => store(morning).terminalStats(Date.parse(`2026-12-16T${time}:00-05:00`), clear)!.to;
    expect(at('08:59')).toBe('2026-12-14');
    expect(at('09:00')).toBe('2026-12-15');
  });
  it('says nothing at all before any line has enough', () => {
    expect(store(morning.slice(0, 19)).terminalStats(NOW, clear)).toBeUndefined();
    expect(terminalStats(ds, { arrivalsAt: () => undefined }, NOW, clear)).toBeUndefined();
  });
  it('splits the day at the rush hours the other numbers use', () => {
    expect([359, 360, 599, 600, 959, 960, 1199, 1200, 1500].map(partOf)).toEqual(['other', 'morning', 'morning', 'other', 'other', 'evening', 'evening', 'other', 'other']);
    expect(addDays('20261215', -27)).toBe('20261118');
  });
  it('travels through the page reader, and a wrong one costs the page nothing else', () => {
    const terminal = store(morning).terminalStats(NOW, clear)!, sample = statsSample() as AvailableStats;
    expect(parseStats({ ...sample, terminal })).toEqual({ ...sample, terminal });
    const line = terminal.routes['165'].morning!;
    for (const wrong of [{ ...terminal, from: '2026-12-16' }, { ...terminal, days: 0 }, { ...terminal, vehicle: 1 }, { ...terminal, routes: {} },
      { ...terminal, routes: { ...terminal.routes, 165: { ...terminal.routes['165'], morning: { ...line, trips: 19 } } } },
      { ...terminal, routes: { ...terminal.routes, 165: { ...terminal.routes['165'], morning: { ...line, usual: 1.5 } } } }]) {
      const read = parseStats({ ...sample, terminal: wrong });
      expect(read).toEqual(parseStats(sample));
    }
  });
});
