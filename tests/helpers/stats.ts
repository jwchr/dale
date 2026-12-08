import { type AvailableStats, type LineStats, type RegionStats } from '../../src/domain/stats';

export const STATS_NOW = Date.parse('2026-12-07T14:16:00-05:00');
export const SAMPLE_AT = STATS_NOW - 120_000;
export const giveAnswer = (rows: unknown[]) => new TextEncoder().encode(JSON.stringify(rows));
export const bus = (id: string, lon = 0.1, lat = 0, route = '165') =>
  ({ VehicleID: id, VehicleLat: lat, VehicleLong: lon, VehicleRoute: route });

export function statsSample(): AvailableStats {
  const region = (now: number, miles: number): RegionStats => ({
    now, miles, hourly: [null, null, ...[0, 200, 260, 760, 510, 410, 320, 520, 360, now], ...Array(12).fill(null)],
    peak: { count: 760, at: SAMPLE_AT - 6 * 3600_000 },
  });
  const line: LineStats = { now: 5, firstSeenAt: SAMPLE_AT - 6 * 3600_000, lastSeenAt: SAMPLE_AT };
  const counts = { runsChecked: 10, late5: 4, late10: 1 };
  return {
    statsVersion: 1, generatedAt: STATS_NOW, sourceAt: SAMPLE_AT, serviceDay: '2026-12-07', since: '2026-12-01', gaps: [], milesRestartAt: null,
    regions: { nj: region(630, 131_400), north: region(200, 48_700), bergen: region(90, 13_000), lines: region(20, 6700) },
    lines: { '163': line, '164': line, '165': line, '166': line },
    yesterday: { date: '2026-12-06', partial: false, routes: {
      '163': null, '164': null,
      '165': { ...counts, worstDelayMs: 18 * 60_000, rush: { runsChecked: 5, late5: 3, late10: 1 }, normal: { runsChecked: 5, late5: 1, late10: 0 } },
      '165T': null, '166': null,
    } },
    ghost: { through: '2026-12-06', latest: 9, week: { scheduled: 1064, moved: 1018, gpsNotMoved: 6, boardNoGps: 27, neither: 13 }, partial: false, oftenMissing: [
      { route: '165', scheduledAt: Date.UTC(2026, 11, 6, 12, 42), to: 'Port Authority Bus Terminal', runs: [true, false, true, true, false, false, true] },
      { route: '163', scheduledAt: Date.UTC(2026, 11, 6, 22, 5), to: null, runs: [false, true, true, false, true, false, false] }] },
    records: { since: '2026-12-01', worstDelay: { delayMs: 47 * 60_000, since: '2026-11-20', sourceAt: STATS_NOW - 3600_000 },
      busiestDay: { date: '2026-12-05', distinct: 2041 }, mostMiles: { date: '2026-12-04', miles: 152_300 } },
  };
}
