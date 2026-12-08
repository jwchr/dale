import { distanceM } from '../src/domain/direction';
import { addDays } from '../src/domain/time';
import { STATS_GAP_MS, STATS_MAX_GAPS, STATS_REGIONS, STATS_ROUTES, isStatsDate, parseStats, statsClock, statsDate, statsDayStart, type LineStats, type StatsGap, type StatsRegion, type StatsRoute, type StatsSnapshot } from '../src/domain/stats';
import { isRailLocation, isVehicleLocationRow, locationFix, locationRoute, locationVehicleId, vehicleLocationRows } from './busdv-archive';
import { compileCountyShapes, type CountyShapes } from './county-shapes';

const NORTH = new Set(['bergen', 'essex', 'hudson', 'morris', 'passaic', 'sussex', 'union', 'warren']);
const MIN_FIX_GAP = 10_000, MAX_FIX_GAP = 180_000, MAX_MPH = 70;
const byKey = <K extends string, V>(keys: readonly K[], make: (key: K) => V) =>
  Object.fromEntries(keys.map(key => [key, make(key)])) as Record<K, V>;
type Fix = NonNullable<ReturnType<typeof locationFix>> & { at: number };
type FinishedRegion = { peak: number; peakAt: number | null; miles: number; distinct: number };
/** `partial` means some of the day had no bus GPS answer, so its totals are lower bounds. */
export type StatsDay = { date: string; partial: boolean; regions: Record<StatsRegion, FinishedRegion | null> };

/** Adds a missing stretch, merging touching ones; past the cap, the two closest merge (overstating, never hiding, missing time). */
export function addGap(gaps: StatsGap[], gap: StatsGap) {
  const last = gaps[gaps.length - 1];
  if (last && gap.from <= last.to) last.to = Math.max(last.to, gap.to);
  else gaps.push({ ...gap });
  while (gaps.length > STATS_MAX_GAPS) {
    let best = 1;
    for (let i = 2; i < gaps.length; i++) if (gaps[i]!.from - gaps[i - 1]!.to < gaps[best]!.from - gaps[best - 1]!.to) best = i;
    gaps[best - 1]!.to = gaps[best]!.to;
    gaps.splice(best, 1);
  }
}

function newRegion() {
  return { now: 0, hourly: Array<number | null>(24).fill(null), peak: { count: 0, at: null as number | null },
    miles: 0, hourIds: new Set<string>(), dayIds: new Set<string>() };
}
const isRoute = (value: string): value is StatsRoute => STATS_ROUTES.some(route => route === value);
const ids = (value: unknown): value is string[] => Array.isArray(value) && value.every(id => typeof id === 'string');
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function createStatsTally({ counties, now }: { counties?: CountyShapes; now: number }) {
  const countyAt = counties && compileCountyShapes(counties);
  const enabled = (key: StatsRegion) => key === 'nj' || key === 'lines' || !!countyAt;
  const newRegions = () => byKey(STATS_REGIONS, key => enabled(key) ? newRegion() : null);
  const newLines = () => byKey<StatsRoute, LineStats>(STATS_ROUTES, () => ({ now: 0, firstSeenAt: null, lastSeenAt: null }));
  let { day, bucket } = statsClock(now);
  let since: string | null = null, sourceAt: number | null = null;
  let regions = newRegions(), lines = newLines(), pending: StatsDay[] = [], gaps: StatsGap[] = [];
  // Positions are ephemeral. A restart intentionally breaks the mileage segment.
  const fixes = new Map<string, Fix>();

  function snapshot(now: number): StatsSnapshot {
    return { statsVersion: 1, generatedAt: now, sourceAt, serviceDay: day, since, gaps: gaps.map(gap => ({ ...gap })),
      regions: byKey(STATS_REGIONS, key => {
        const region = regions[key];
        if (!region) return null;
        const { now, hourly, peak, miles } = region;
        return { now, hourly: [...hourly], peak: { ...peak }, miles: Math.round(miles) };
      }),
      lines: byKey(STATS_ROUTES, key => ({ ...lines[key] })) };
  }

  function addVehicleAnswer(bytes: Uint8Array, at: number) {
    if (!Number.isSafeInteger(at) || at < 0 || at > 8.64e15 || (sourceAt !== null && at <= sourceAt)) return false;
    const rows = vehicleLocationRows(bytes);
    if (!rows || (rows.length > 0 && !rows.some(isVehicleLocationRow))) return false;
    const time = statsClock(at);
    if (time.day !== day || sourceAt === null) {
      if (sourceAt !== null) {
        // The previous day ends at the next 3 AM; a late last answer leaves its tail missing.
        const end = statsDayStart(statsDate(addDays(day.replaceAll('-', ''), 1)));
        if (end - sourceAt > STATS_GAP_MS) addGap(gaps, { from: sourceAt, to: end });
        pending.push({ date: day, partial: gaps.length > 0, regions: byKey(STATS_REGIONS, key => {
          const r = regions[key];
          return r && { peak: r.peak.count, peakAt: r.peak.at, miles: Math.round(r.miles), distinct: r.dayIds.size };
        }) });
      }
      regions = newRegions(); lines = newLines(); day = time.day; gaps = [];
      // Counting that starts after 3 AM (first answer ever, or after an outage across midnight) misses the start.
      const start = statsDayStart(day);
      if (at - start > STATS_GAP_MS) addGap(gaps, { from: start, to: at });
    } else if (at - sourceAt > STATS_GAP_MS) {
      addGap(gaps, { from: sourceAt, to: at });
    }
    if (time.day === day && sourceAt !== null && bucket !== time.bucket) {
      for (const region of Object.values(regions)) region?.hourIds.clear();
    }
    sourceAt = at; bucket = time.bucket; since ??= day;
    for (const region of Object.values(regions)) if (region) region.now = 0;
    for (const line of Object.values(lines)) line.now = 0;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!isVehicleLocationRow(row)) continue;
      const id = locationVehicleId(row), route = locationRoute(row), fix = locationFix(row);
      if (!id || !fix || seen.has(id) || isRailLocation(route, id)) continue;
      seen.add(id);
      const previous = fixes.get(id);
      fixes.set(id, { ...fix, at });
      const gap = previous ? at - previous.at : 0;
      const miles = previous && gap >= MIN_FIX_GAP && gap <= MAX_FIX_GAP ? distanceM(previous, fix) / 1609.344 : 0;
      const accepted = miles * 3600_000 < MAX_MPH * gap ? miles : 0;
      const county = countyAt?.(fix.lon, fix.lat);
      const member = { nj: true, north: !!county && NORTH.has(county), bergen: county === 'bergen', lines: isRoute(route) };
      for (const key of STATS_REGIONS) {
        const r = regions[key];
        if (!r || !member[key]) continue;
        r.now++; r.hourIds.add(id); r.dayIds.add(id); r.miles += accepted;
      }
      if (isRoute(route)) {
        const line = lines[route];
        line.now++; line.firstSeenAt ??= at; line.lastSeenAt = at;
      }
    }
    for (const [id, fix] of fixes) if (at - fix.at > MAX_FIX_GAP) fixes.delete(id);
    for (const r of Object.values(regions)) {
      if (!r) continue;
      r.hourly[bucket] = r.hourIds.size;
      if (r.peak.at === null || r.now > r.peak.count) r.peak = { count: r.now, at };
    }
    return true;
  }

  function serialize() {
    return JSON.stringify({ public: snapshot(sourceAt ?? now), pending,
      private: byKey(STATS_REGIONS, key => {
        const r = regions[key];
        return r && { miles: r.miles, hourIds: [...r.hourIds], dayIds: [...r.dayIds] };
      }) });
  }

  function restore(json: unknown) {
    if (typeof json !== 'string') return false;
    try {
      const saved = JSON.parse(json);
      const data = parseStats({ ...saved.public, yesterday: null, ghost: null, records: null });
      if (!data || 'state' in data || data.sourceAt > now || !Array.isArray(saved.pending)) return false;
      const restored = newRegions();
      for (const key of STATS_REGIONS) {
        const r = data.regions[key], details = saved.private?.[key];
        if (!enabled(key) || !r) continue;
        if (!details || !Number.isFinite(details.miles) || details.miles < 0 || Math.round(details.miles) !== r.miles
          || !ids(details.hourIds) || !ids(details.dayIds)) return false;
        restored[key] = { ...r, miles: details.miles, hourIds: new Set(details.hourIds), dayIds: new Set(details.dayIds) };
      }
      const days: StatsDay[] = [];
      for (const row of saved.pending) {
        if (!isStatsDate(row?.date) || row.date >= data.serviceDay || !row.regions || typeof row.partial !== 'boolean') return false;
        const totals = byKey(STATS_REGIONS, key => {
          const r = row.regions[key];
          if (r === null) return null;
          if (!r || !isCount(r.peak) || !isCount(r.distinct) || r.distinct < r.peak || !isCount(r.miles)
            || (r.peakAt !== null && !isCount(r.peakAt))) throw new Error('Invalid stats day');
          return { peak: r.peak, peakAt: r.peakAt, miles: r.miles, distinct: r.distinct };
        });
        days.push({ date: row.date, partial: row.partial, regions: totals });
      }
      regions = restored; lines = data.lines; pending = days; gaps = data.gaps; fixes.clear();
      day = data.serviceDay; bucket = statsClock(data.sourceAt).bucket; sourceAt = data.sourceAt; since = data.since;
      return true;
    } catch { return false; }
  }

  return { addVehicleAnswer, snapshot, serialize, restore, finishedDays: () => structuredClone(pending),
    markFinishedThrough: (date: string) => { pending = pending.filter(row => row.date > date); } };
}
