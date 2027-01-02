import { type AvailableStats, type EstimateStats, type LineStats, type RegionStats, type TerminalStats, type TrainStats } from '../../src/domain/stats';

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

export function trainStatsSample(): TrainStats {
  const coast = { line: 'NJCL', measured: 200, notMeasured: 3, cutShort: 2, canceled: 1, knownDays: 1, allDays: 1,
    onTimeShare: 199 / 200, median: 0, nineInTen: 1 };
  const shuttle = { line: 'PRIN', measured: 0, notMeasured: 4, cutShort: 0, canceled: 0, knownDays: 0, allDays: 1,
    onTimeShare: null, median: null, nineInTen: null, zeroOnly: true } as const;
  return {
    yesterday: { date: '2026-12-06', partial: true, unknownLine: 1, lines: [shuttle, coast] },
    week: { from: '2026-11-30', through: '2026-12-06', countedDays: 5, partial: 2, unknownLine: 2, lines: [
      { ...coast, measured: 450, knownDays: 3, allDays: 5, onTimeShare: 422 / 450, median: 1, nineInTen: 6 },
      { ...shuttle, notMeasured: 20, allDays: 5 },
      { ...coast, line: 'MNBN', measured: 200, notMeasured: 0, cutShort: 0, canceled: 0, knownDays: 1, allDays: 5,
        onTimeShare: 1 / 200, median: 'over', nineInTen: 'over' },
    ] },
  };
}

export function estimateStatsSample(): EstimateStats {
  const none = { day: null, recent: null };
  return { date: '2026-12-06', from: '2026-11-09', days: 27, routes: {
    '163': { day: { checked: 99, within3: 90, usual: 0 }, recent: { checked: 1200, within3: 1032, usual: 0 } },
    '164': { day: { checked: 100, within3: 50, usual: -2 }, recent: { checked: 900, within3: 700, usual: -10 } },
    '165': { day: { checked: 2714, within3: 2171, usual: 1 }, recent: { checked: 71_402, within3: 57_835, usual: 30 } },
    '165T': none, '166': none,
  } };
}

export function terminalStatsSample(): TerminalStats {
  const none = { morning: null, evening: null, other: null };
  return { from: '2026-11-09', to: '2026-12-04', days: 17, routes: {
    '163': { morning: { trips: 240, usual: 13 }, evening: { trips: 198, usual: 17 }, other: { trips: 410, usual: 4 } },
    '164': { morning: { trips: 120, usual: 9 }, evening: null, other: { trips: 88, usual: 1 } },
    '165': { morning: { trips: 300, usual: 104 }, evening: { trips: 20, usual: 0 }, other: { trips: 500, usual: -3 } },
    '165T': none, '166': none,
  } };
}
