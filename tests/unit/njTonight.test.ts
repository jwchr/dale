import { describe, expect, it } from 'vitest';
import { NJ_TONIGHT_COUNT, njLeavesDay, njTonightRows, njTonightShown, type NjTonightRow } from '../../src/domain/njTonight';
import { NJ_TONIGHT_DRIVE, NJ_TONIGHT_TARGET_STOP } from '../../src/data/njTonight';
import type { Dataset } from '../../src/domain/types';

// Synthetic schedule; the car-time table below is made up too.
const hm = (h: number, m: number) => (h * 60 + m) * 60;
const drive = { near: [1000, 120], mid: [3000, 300], target: [0, 0] } as const;
const at = (iso: string) => Date.parse(iso);
function ds(extra: Partial<Dataset> = {}): Dataset {
  return {
    meta: { demo: false, source: 'Synthetic', feedVersion: 'x', builtAt: '2026-12-01T10:00:00Z', timezone: 'America/New_York' },
    routes: [{ id: 'r1', shortName: '1', longName: 'One' }, { id: 'r2', shortName: '2', longName: 'Two' }],
    stops: [{ id: 'pabt', name: 'Terminal', terminal: 'PABT' }, { id: 'pabt2', name: 'Terminal upper', terminal: 'PABT' },
      { id: 'near', name: 'Near' }, { id: 'mid', name: 'Mid' }, { id: 'target', name: 'Target' }, { id: 'far', name: 'Far' }],
    patterns: [
      // Slow bus: leaves first, gets there last.
      { id: 'p1', routeId: 'r1', stopIds: ['pabt', 'mid', 'near', 'far'], directionId: 1, headsign: 'ONE' },
      // Fast bus: leaves later, gets there first; it may not let riders off at "near".
      { id: 'p2', routeId: 'r2', stopIds: ['pabt', 'near', 'mid', 'far'], directionId: 1, headsign: 'TWO', noDropOff: [1] },
      { id: 'p3', routeId: 'r2', stopIds: ['pabt', 'far'], directionId: 1, headsign: 'FAR' },
      { id: 'p4', routeId: 'r1', stopIds: ['pabt', 'pabt2', 'target'], directionId: 1, headsign: 'BOTH' },
    ],
    trips: [
      { id: 't1', patternId: 'p1', serviceId: 'd', times: [hm(23, 45), hm(24, 10), hm(24, 30), hm(24, 40)] },
      { id: 't2', patternId: 'p2', serviceId: 'd', times: [hm(23, 50), hm(24, 0), hm(24, 5), hm(24, 30)] },
      { id: 't3', patternId: 'p3', serviceId: 'd', times: [hm(23, 41), hm(24, 30)] },
    ],
    calendars: { d: { days: [true, true, true, true, true, true, true], start: '20260101', end: '20271231', added: [], removed: [] } },
    ...extra,
  };
}

describe('njTonightRows', () => {
  const now = at('2026-12-04T23:40:00-05:00');

  it('sorts by arrival, picks the best drop stop, skips no-drop-off stops and trips that never get close', () => {
    const rows = njTonightRows(ds(), drive, now);
    expect(rows.map(r => [r.dep.tripId, r.dropStopId, new Date(r.arrives).toISOString()])).toEqual([
      // t2: "near" is pick-up only, so it drops at "mid" 12:05 + 5 min = 12:10.
      ['t2', 'mid', '2026-12-05T05:10:00.000Z'],
      // t1: mid 12:10 + 5 = 12:15 beats near 12:30 + 2 = 12:32.
      ['t1', 'mid', '2026-12-05T05:15:00.000Z'],
    ]);
    expect(rows[0]).toMatchObject({ driveMeters: 3000, driveSeconds: 300, dropAt: at('2026-12-05T00:05:00-05:00') });
  });

  it('keeps buses leaving within a minute ago and up to the window, and nothing outside it', () => {
    expect(njTonightRows(ds(), drive, at('2026-12-04T23:46:00-05:00')).map(r => r.dep.tripId)).toEqual(['t2', 't1']);
    expect(njTonightRows(ds(), drive, at('2026-12-04T23:47:00-05:00')).map(r => r.dep.tripId)).toEqual(['t2']);
    expect(njTonightRows(ds(), drive, at('2026-12-04T23:00:00-05:00'), 40 * 60_000).map(r => r.dep.tripId)).toEqual([]);
  });

  it('uses the closest stop for a bus that never comes within 3 miles, and the earliest arrival within 3 miles', () => {
    // t1 calls at mid, near, far: with only mid and far in the outer ring it gets far (closer) though mid is earlier.
    const outer = { mid: [7000, 300], far: [6000, 900] } as const;
    expect(njTonightRows(ds(), outer, at('2026-12-04T23:44:00-05:00')).find(r => r.dep.tripId === 't1')).toMatchObject({ dropStopId: 'far', driveMeters: 6000 });
    // A stop within 3 miles always wins over a closer-to-the-route outer stop.
    const mixed = { mid: [4000, 900], far: [4900, 60] } as const;
    expect(njTonightRows(ds(), mixed, at('2026-12-04T23:44:00-05:00')).find(r => r.dep.tripId === 't1')).toMatchObject({ dropStopId: 'mid' });
  });

  it('lists nothing that left before a chosen leaving time when the grace is 0', () => {
    expect(njTonightRows(ds(), drive, at('2026-12-04T23:46:00-05:00'), undefined, 0).map(r => r.dep.tripId)).toEqual(['t2']);
    expect(njTonightRows(ds(), drive, at('2026-12-04T23:45:00-05:00'), undefined, 0).map(r => r.dep.tripId)).toEqual(['t2', 't1']);
  });

  it('finds tomorrow-dated trips after midnight', () => {
    const rows = njTonightRows(ds(), drive, at('2026-12-05T23:30:00-05:00'));
    expect(rows.map(r => [r.dep.tripId, r.dep.serviceDate])).toEqual([['t2', '20261205'], ['t1', '20261205']]);
  });

  it('finds a trip on tomorrow\'s service day that leaves after midnight', () => {
    const d = ds({ trips: [{ id: 't8', patternId: 'p1', serviceId: 'd', times: [hm(0, 15), hm(0, 30), hm(0, 45), hm(0, 50)] }] });
    const rows = njTonightRows(d, drive, at('2026-12-05T23:30:00-05:00'));
    expect(rows.map(r => [r.dep.tripId, r.dep.serviceDate, new Date(r.dep.departs).toISOString()]))
      .toEqual([['t8', '20261206', '2026-12-06T05:15:00.000Z']]);
  });

  it('finds trips from yesterday\'s service day that leave after midnight', () => {
    const d = ds({ trips: [{ id: 't5', patternId: 'p1', serviceId: 'd', times: [hm(24, 20), hm(24, 40), hm(25, 0), hm(25, 10)] }] });
    const rows = njTonightRows(d, drive, at('2026-12-05T00:10:00-05:00'));
    expect(rows.map(r => [r.dep.tripId, r.dep.serviceDate, new Date(r.dep.departs).toISOString()]))
      .toEqual([['t5', '20261204', '2026-12-05T05:20:00.000Z']]);
  });

  it('keeps a bus that left at 11:59 PM within the one-minute grace at 12:00 AM', () => {
    const d = ds({ trips: [{ id: 't6', patternId: 'p1', serviceId: 'd', times: [hm(23, 59), hm(24, 20), hm(24, 40), hm(24, 50)] }] });
    expect(njTonightRows(d, drive, at('2026-12-05T00:00:00-05:00')).map(r => [r.dep.tripId, r.dep.serviceDate])).toEqual([['t6', '20261204']]);
    expect(njTonightRows(d, drive, at('2026-12-05T00:01:00-05:00'))).toEqual([]);
  });

  it('carries the estimate flag of the chosen drop-off stop', () => {
    const d = ds({ trips: [{ id: 't7', patternId: 'p1', serviceId: 'd', times: [hm(23, 45), hm(24, 10), hm(24, 30), hm(24, 40)], estimated: [1] }] });
    expect(njTonightRows(d, drive, now).map(r => [r.dropStopId, r.dropEstimated])).toEqual([['mid', true]]);
    const published = ds();
    published.trips = published.trips.map(t => ({ ...t, arrivals: [...t.times] }));
    expect(njTonightRows(published, drive, now).every(r => !r.dropEstimated)).toBe(true);
  });

  it('marks the drop-off time as an estimate when NJ Transit publishes no arrival there', () => {
    const d = ds({ trips: [{ id: 't10', patternId: 'p1', serviceId: 'd', times: [hm(23, 45), hm(24, 10), hm(24, 30), hm(24, 40)],
      arrivals: [hm(23, 45), null, hm(24, 30), hm(24, 40)] }] });
    const [row] = njTonightRows(d, drive, now);
    expect(row).toMatchObject({ dropStopId: 'mid', dropEstimated: true });
    expect(row!.dropAt - row!.dep.departs).toBe(25 * 60_000);
  });

  it('uses the published arrival at the drop stop, not the departure after the bus waits there', () => {
    const d = ds({ trips: [{ id: 't9', patternId: 'p1', serviceId: 'd', times: [hm(23, 45), hm(24, 10), hm(24, 30), hm(24, 40)],
      arrivals: [null, hm(24, 5), null, null] }] });
    const [row] = njTonightRows(d, drive, now);
    expect(row!.dropStopId).toBe('mid');
    expect(row!.dropAt - row!.dep.departs).toBe(20 * 60_000);
    expect(row!.arrives - row!.dropAt).toBe(300_000);
  });

  it('lists a trip that calls at two terminal stops once, from the first one', () => {
    const d = ds({ trips: [{ id: 't4', patternId: 'p4', serviceId: 'd', times: [hm(23, 50), hm(23, 55), hm(24, 20)] }] });
    const rows = njTonightRows(d, drive, now);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dep.stopIndex).toBe(0);
    expect(rows[0]!.dropStopId).toBe('target');
  });

  it('keeps a two-terminal trip from its later terminal stop once the first one has left', () => {
    const d = ds({ trips: [{ id: 't4', patternId: 'p4', serviceId: 'd', times: [hm(23, 50), hm(23, 55), hm(24, 20)] }] });
    const rows = njTonightRows(d, drive, at('2026-12-04T23:51:10-05:00'));
    expect(rows.map(r => [r.dep.tripId, r.dep.stopIndex])).toEqual([['t4', 1]]);
  });

  it('looks 12 hours ahead by default, so an overnight list still fills up', () => {
    // t1 leaves 11:45 PM: listed from 11:46 AM (11 h 59 min before), not from 11:44 AM (12 h 1 min before).
    expect(njTonightRows(ds(), drive, at('2026-12-04T11:46:00-05:00')).map(r => r.dep.tripId)).toContain('t1');
    expect(njTonightRows(ds(), drive, at('2026-12-04T11:44:00-05:00')).map(r => r.dep.tripId)).not.toContain('t1');
  });

  it('shows the first 10 buses on ticked lines, and boxes for those lines plus the unticked ones', () => {
    const route = (id: string) => ({ id, shortName: id, longName: id });
    const row = (i: number, routeId: string) => ({ dep: { route: route(routeId), tripInstanceId: `x${i}` }, arrives: i } as unknown as NjTonightRow);
    // 12 buses on line 1, then 3 on line 2, then one on line 3.
    const all = [...Array.from({ length: 12 }, (_, i) => row(i, '1')), row(12, '2'), row(13, '2'), row(14, '2'), row(15, '3')];
    const open = njTonightShown(all, []);
    expect(NJ_TONIGHT_COUNT).toBe(10);
    expect(open.rows.map(r => r.arrives)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(open.routes.map(r => r.id)).toEqual(['1']);
    const hid1 = njTonightShown(all, ['1']);
    expect(hid1.rows.map(r => r.arrives)).toEqual([12, 13, 14, 15]);
    expect(hid1.routes.map(r => r.id)).toEqual(['1', '2', '3']);
    expect(njTonightShown(all, ['1', '2', '3'])).toMatchObject({ rows: [], routes: [{ id: '1' }, { id: '2' }, { id: '3' }] });
    // Line 3 ticked again: its bus is 16th, so it is not listed, but its box stays (Neon review, Dec 5).
    expect(njTonightShown(all, [], ['3']).routes.map(r => r.id)).toEqual(['1', '3']);
    expect(njTonightShown(all, []).routes.map(r => r.id)).toEqual(['1']);
  });

  it('returns nothing without a terminal stop', () => {
    expect(njTonightRows(ds({ stops: [{ id: 'near', name: 'Near' }] }), drive, now)).toEqual([]);
  });

  it('ships a car-time table that includes the target stop at zero and only sane values', () => {
    expect(NJ_TONIGHT_DRIVE[NJ_TONIGHT_TARGET_STOP]).toEqual([0, 0]);
    for (const [meters, seconds] of Object.values(NJ_TONIGHT_DRIVE)) {
      expect(meters).toBeGreaterThanOrEqual(0);
      expect(meters).toBeLessThanOrEqual(5 * 1609.344);
      expect(seconds).toBeGreaterThanOrEqual(0);
      expect(seconds).toBeLessThan(30 * 60);
    }
  });
});

describe('next-morning buses are marked (Neon review, Dec 5)', () => {
  it('says tomorrow in both languages only when asked', async () => {
    const { strings } = await import('../../src/ui/i18n');
    expect(strings.en.njTonight.leaves('6:15 AM', true)).toBe('Leaves Port Authority tomorrow at 6:15 AM');
    expect(strings.en.njTonight.leaves('11:50 PM')).toBe('Leaves Port Authority at 11:50 PM');
    expect(strings.es.njTonight.leaves('6:15 a.m.', true)).toBe('Sale de Port Authority mañana a las 6:15 a.m.');
    expect(strings.es.njTonight.leaves('1:05 a.m.', true)).toBe('Sale de Port Authority mañana a la 1:05 a.m.');
    expect(strings.en.njTonight.leaves('1:00 AM', '12/7/2026')).toBe('Leaves Port Authority on 12/7/2026 at 1:00 AM');
    expect(strings.es.njTonight.leaves('1:00 a.m.', '7/12/2026')).toBe('Sale de Port Authority el 7/12/2026 a la 1:00 a.m.');
  });
});

describe('which day a departure is on (CodeRabbit review, Dec 5)', () => {
  it('says tomorrow only for the next calendar day, across month and year ends', () => {
    expect(njLeavesDay('20261205', '20261205')).toBeUndefined();
    expect(njLeavesDay('20261204', '20261205')).toBeUndefined(); // left in the last minute before midnight
    expect(njLeavesDay('20261206', '20261205')).toBe('tomorrow');
    expect(njLeavesDay('20261207', '20261205')).toBe('20261207');
    expect(njLeavesDay('20270101', '20261231')).toBe('tomorrow');
    expect(njLeavesDay('20261201', '20261130')).toBe('tomorrow');
  });
});
