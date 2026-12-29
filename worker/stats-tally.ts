import { createHmac } from 'node:crypto';
import { readLoad, secondFeedLoad, type Load } from '../src/domain/crowding';
import { distanceM } from '../src/domain/direction';
import { FLEET_LIMIT_MS, FLEET_MAX, FLEET_MAX_AGE_MS, FLEET_SOURCE, FLEET_TRAIN_SOURCE, fleetFromV1, isFleetRoute, readWas,
  type FleetPacket, type FleetPacket2, type FleetPlace, type FleetVehicle } from '../src/domain/fleet';
import { addDays } from '../src/domain/time';
import { STATS_GAP_MS, STATS_MAX_GAPS, STATS_REGIONS, STATS_ROUTES, isStatsDate, parseStats, statsClock, statsDate, statsDayStart, type LineStats, type StatsGap, type StatsRegion, type StatsRoute, type StatsSnapshot } from '../src/domain/stats';
import { isRailLocation, isVehicleLocationRow, locationFix, locationRoute, locationVehicleId, vehicleLocationRows } from './busdv-archive';
import { compileCountyShapes, type CountyShapes } from './county-shapes';
import type { TrainFleet } from './train-fleet';
import { placesBefore, servedPlaces } from './vehicle-trail';

const NORTH = new Set(['bergen', 'essex', 'hudson', 'morris', 'passaic', 'sussex', 'union', 'warren']);
// Poll-time jitter of about 15 s on a 30 s step can inflate highway speeds; real teleports are far above 100 mph.
const MIN_FIX_GAP = 10_000, MAX_FIX_GAP = 180_000, MAX_MPH = 100;
/** How far a place on the list can trail its answer: NJ Transit's buses report about every 30 seconds. */
const LIST_LAG_MS = 30_000;
/** The fleet's source while the main GPS feed stands in for the list of every bus: true of both. */
const FLEET_EITHER_SOURCE = 'NJ Transit';
/** Most whole no-GPS days one rollover records (a month); older ones in a longer outage are left out. */
const STATS_MISSED_DAYS_MAX = 31;
/** A saved tally up to this far ahead of the clock is kept, so a backward clock correction does not drop it. */
export const STATS_CLOCK_SKEW_MS = 60 * 60_000;
const byKey = <K extends string, V>(keys: readonly K[], make: (key: K) => V) =>
  Object.fromEntries(keys.map(key => [key, make(key)])) as Record<K, V>;
/** `own` marks a place timed by the bus's own report (main GPS feed); without it `at` is the time of the list's answer. */
type Fix = NonNullable<ReturnType<typeof locationFix>> & { at: number; own?: boolean; route?: string; load?: Load;
  /** Its earlier places, for a map that has just opened. Saved too: this object leaves memory between two answers. */
  was?: readonly FleetPlace[] };
type FinishedRegion = { peak: number; peakAt: number | null; miles: number; distinct: number };
/** `partial` means some of the day had no bus GPS answer, so its totals are lower bounds. */
export type StatsDay = { date: string; partial: boolean; milesPartial: boolean; regions: Record<StatsRegion, FinishedRegion | null> };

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
const newLines = () => byKey<StatsRoute, LineStats>(STATS_ROUTES, () => ({ now: 0, firstSeenAt: null, lastSeenAt: null }));
const round5 = (value: number) => Math.round(value * 1e5) / 1e5;

function fleetKey(seed: string, day: string, id: string) {
  // The random seed stays in the private checkpoint. Letters keep numeric vehicle IDs out of keys.
  const key = createHmac('sha256', seed).update(`${day}:${id}`).digest('hex').slice(0, 24)
    .replace(/\d/g, digit => 'ghijklmnop'[Number(digit)]!);
  return key.includes(id) ? key.toUpperCase() : key;
}

type TallyState = {
  day: string; bucket: number; since: string | null; sourceAt: number | null; milesRestartAt: number | null;
  restartPending: boolean; regions: Record<StatsRegion, ReturnType<typeof newRegion> | null>;
  lines: ReturnType<typeof newLines>; pending: StatsDay[]; gaps: StatsGap[]; fixes: Map<string, Fix>;
  railFixes: Map<string, Fix>; fleetSeed?: string; fromMain?: boolean;
};
type StatsTally = {
  snapshot(now: number): StatsSnapshot;
  /** Undefined before any answer; null while the saved answer is ahead of the clock (retry later). */
  fleet(now: number, places?: boolean): FleetPacket | undefined | null;
  /** `places` adds each vehicle's earlier places (/v3/fleet/start). */
  fleet2(now: number, trains?: TrainFleet, trainMaxAgeMs?: number, places?: boolean): FleetPacket2 | undefined | null;
  addVehicleAnswer(bytes: Uint8Array, at: number): boolean;
  /** `ownTimes` is set only for rows Dale built from the main GPS feed: only those carry a report time that is trusted. */
  addVehicleRows(rows: unknown[] | undefined, at: number, ownTimes?: boolean): boolean;
  serviceDay(): string;
  serialize(): string;
  /** `at` is the current time for the clock-skew check (defaults to the time the tally was made). */
  restore(json: unknown, at?: number): boolean;
  fork(): StatsTally;
  finishedDays(): StatsDay[];
  markFinishedThrough(date: string): void;
};

export function createStatsTally({ counties, now }: { counties?: CountyShapes; now: number }) {
  return createTally(now, counties && compileCountyShapes(counties));
}

function createTally(now: number, countyAt?: ReturnType<typeof compileCountyShapes>, initial?: TallyState): StatsTally {
  const enabled = (key: StatsRegion) => key === 'nj' || key === 'lines' || !!countyAt;
  const newRegions = () => byKey(STATS_REGIONS, key => enabled(key) ? newRegion() : null);
  const state: TallyState = initial ?? {
    ...statsClock(now), since: null, sourceAt: null, milesRestartAt: null, restartPending: false,
    regions: newRegions(), lines: newLines(), pending: [], gaps: [], fixes: new Map(), railFixes: new Map(),
  };
  let { day, bucket, since, sourceAt, milesRestartAt, restartPending, regions, lines, pending, gaps, fleetSeed } = state;
  /** Whether the newest answer came from the main GPS feed, for the fleet's source line. */
  let fromMain = state.fromMain ?? false;
  const { fixes, railFixes } = state;

  function snapshot(now: number): StatsSnapshot {
    return { statsVersion: 1, generatedAt: now, sourceAt, serviceDay: day, since, milesRestartAt, gaps: gaps.map(gap => ({ ...gap })),
      regions: byKey(STATS_REGIONS, key => {
        const region = regions[key];
        if (!region) return null;
        const { now, hourly, peak, miles } = region;
        return { now, hourly: [...hourly], peak: { ...peak }, miles: Math.round(miles) };
      }),
      lines: byKey(STATS_ROUTES, key => ({ ...lines[key] })) };
  }

  function fleet(now: number, places = false): FleetPacket | undefined | null {
    if (sourceAt === null) return;
    if (sourceAt > now) return null;
    const vehicles: FleetVehicle[] = [];
    if (fleetSeed && now - sourceAt <= FLEET_MAX_AGE_MS) {
      // Keys follow the saved answer's day, so one answer is never served under two days' keys.
      const keyDay = statsClock(sourceAt).day;
      const newest = new Map(fixes), oldest = Math.max(now - FLEET_MAX_AGE_MS, statsDayStart(keyDay));
      for (const [id, fix] of railFixes) {
        if (fix.at > (newest.get(id)?.at ?? -1)) newest.set(id, fix);
      }
      for (const [id, fix] of newest) {
        // A position last seen on the day before the answer's day keeps yesterday's key out of today's list.
        if (!fix.route || now - fix.at > FLEET_MAX_AGE_MS || statsClock(fix.at).day !== keyDay) continue;
        vehicles.push({ key: fleetKey(fleetSeed, keyDay, id), kind: fix === railFixes.get(id) ? 'lightrail' : 'bus',
          route: fix.route, lat: round5(fix.lat), lon: round5(fix.lon), at: fix.at, ...(fix.load && { load: fix.load }),
          ...(places && servedPlaces(fix.was, oldest)) });
      }
      vehicles.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    }
    const omitted = vehicles.length - FLEET_MAX;
    return { v: 1, source: fromMain ? FLEET_EITHER_SOURCE : FLEET_SOURCE, receivedAt: now, sourceAt, vehicles: vehicles.slice(0, FLEET_MAX),
      ...(omitted > 0 && { omitted }) };
  }

  function fleet2(now: number, trains?: TrainFleet, trainMaxAgeMs = FLEET_MAX_AGE_MS, places = false): FleetPacket2 | undefined | null {
    const buses = fleet(now, places);
    if (buses === null) return null;
    const packet: FleetPacket2 = buses ? fleetFromV1(buses) : { v: 2, receivedAt: now, sources: {}, vehicles: [] };
    if (!trains || trains.sourceAt > now || now - trains.sourceAt > FLEET_MAX_AGE_MS) return buses && packet;

    packet.sources.train = { source: FLEET_TRAIN_SOURCE, sourceAt: trains.sourceAt };
    // Trains can report before the first bus answer ever arrives; the seed is saved once a bus answer makes the tally restorable.
    fleetSeed ??= crypto.randomUUID();
    const keyDay = statsClock(trains.sourceAt).day;
    const keys = new Set(packet.vehicles.map(vehicle => vehicle.key));
    let omitted = (packet.omitted ?? 0) + (trains.omitted ?? 0);
    for (const { id, route, lat, lon, at, load, was } of trains.fixes) {
      // The answer itself must be fresh (above); on /v3/fleet a train's own report may be older (D118).
      if (at > trains.sourceAt || now - at > trainMaxAgeMs) continue;
      const key = fleetKey(fleetSeed, keyDay, `train:${id}`);
      if (keys.has(key)) continue;
      keys.add(key);
      if (packet.vehicles.length >= FLEET_MAX) { omitted++; continue; }
      packet.vehicles.push({ key, kind: 'train', route, lat: round5(lat), lon: round5(lon), at, ...(load && { load }),
        ...(places && servedPlaces(was, Math.max(now - trainMaxAgeMs, statsDayStart(keyDay)))) });
    }
    if (omitted > 0) packet.omitted = omitted;
    return packet;
  }

  const newTime = (at: number) => Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15 && (sourceAt === null || at > sourceAt);

  function addVehicleRows(rows: unknown[] | undefined, at: number, ownTimes = false) {
    if (!newTime(at)) return false;
    if (!rows || (rows.length > 0 && !rows.some(isVehicleLocationRow))) return false;
    fleetSeed ??= crypto.randomUUID();
    const time = statsClock(at);
    const missing = sourceAt !== null && at - sourceAt > STATS_GAP_MS;
    if (time.day !== day || sourceAt === null) {
      if (sourceAt !== null) {
        // Measure the whole gap first, then clip the old day's tail at its next 3 AM.
        const end = statsDayStart(statsDate(addDays(day.replaceAll('-', ''), 1)));
        if (missing && end > sourceAt) addGap(gaps, { from: sourceAt, to: end });
        pending.push({ date: day, partial: gaps.length > 0, milesPartial: milesRestartAt !== null, regions: byKey(STATS_REGIONS, key => {
          const r = regions[key];
          return r && { peak: r.peak.count, peakAt: r.peak.at, miles: Math.round(r.miles), distinct: r.dayIds.size };
        }) });
        // Whole service days with no GPS answer at all are still finished days: record them as partial with no
        // totals (never zeros), so they stay out of records. A long outage records at most the last month of them.
        const after = (date: string, n: number) => statsDate(addDays(date.replaceAll('-', ''), n));
        const oldest = after(time.day, -STATS_MISSED_DAYS_MAX), first = after(day, 1);
        for (let date = oldest > first ? oldest : first; date < time.day; date = after(date, 1)) {
          pending.push({ date, partial: true, milesPartial: true, regions: byKey(STATS_REGIONS, () => null) });
        }
      }
      regions = newRegions(); lines = newLines(); day = time.day; gaps = []; milesRestartAt = null;
      const start = statsDayStart(day);
      if (sourceAt === null ? at - start > STATS_GAP_MS : missing && at > start) addGap(gaps, { from: start, to: at });
    } else if (missing) {
      addGap(gaps, { from: sourceAt, to: at });
    }
    if (time.day === day && sourceAt !== null && bucket !== time.bucket) {
      for (const region of Object.values(regions)) region?.hourIds.clear();
    }
    if (restartPending && sourceAt !== null && at - sourceAt <= STATS_GAP_MS) milesRestartAt = at;
    restartPending = false;
    sourceAt = at; bucket = time.bucket; since ??= day; fromMain = ownTimes;
    for (const region of Object.values(regions)) if (region) region.now = 0;
    for (const line of Object.values(lines)) line.now = 0;
    const seen = new Set<string>(), dayStart = statsDayStart(day);
    for (const row of rows) {
      if (!isVehicleLocationRow(row)) continue;
      const id = locationVehicleId(row), fix = locationFix(row);
      if (!id || !fix) continue;
      // A light rail car whose report names no line keeps its line, so it is never counted as a bus.
      const route = locationRoute(row) || (ownTimes && railFixes.get(id)?.route) || '';
      // The list of every bus gives no report time, so its answer's own time stands in. Rows Dale built from the main GPS
      // feed carry theirs; a field of that name in NJ Transit's own list is never read (Neon on #673).
      const reported = ownTimes ? row.reportedAt : undefined;
      const seenAt = Number.isSafeInteger(reported) && (reported as number) > 0 ? Math.min(reported as number, at) : at;
      if (at - seenAt > MAX_FIX_GAP) continue;
      const previous = fixes.get(id);
      // The main feed names no route for a bus between trips: for those minutes the bus keeps the route the list gave it.
      const place = { ...fix, at: seenAt, ...(ownTimes && { own: true }), route: isFleetRoute(route) ? route : ownTimes ? previous?.route : undefined };
      if (isRailLocation(route, id)) {
        const held = railFixes.get(id);
        if (!held || seenAt > held.at) railFixes.set(id, { ...place, was: placesBefore(held, seenAt) });
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const load = secondFeedLoad(row.VehiclePassengerLoad);
      // A report no newer than the place already held never replaces it, so the bus is not put back and no distance is counted twice.
      const newer = !previous || seenAt > previous.at;
      if (newer) fixes.set(id, { ...place, ...(load && { load }), was: placesBefore(previous, seenAt) });
      // The time between the two places as each was timed: answer to answer for the list, report to report for the
      // main feed. Timing a report by its answer would pass a jump as slow driving (CodeRabbit and Neon on #673).
      // From the list to the main feed it is answer to answer too: the list's place has no report time, and measuring
      // from its answer to the next report leaves out most of the stretch and dropped its miles. At most one answer's
      // worth is added, so a report that was already old gives a jump no more time (Neon on #685).
      const gap = previous ? (ownTimes && !previous.own ? Math.min(at, seenAt + LIST_LAG_MS) : seenAt) - previous.at : 0;
      const miles = previous && newer && gap >= MIN_FIX_GAP && gap <= MAX_FIX_GAP ? distanceM(previous, fix) / 1609.344 : 0;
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
        const reportAt = Math.max(seenAt, dayStart);
        line.now++; line.firstSeenAt = Math.min(line.firstSeenAt ?? reportAt, reportAt); line.lastSeenAt = Math.max(line.lastSeenAt ?? reportAt, reportAt);
      }
    }
    for (const [id, fix] of fixes) if (at - fix.at > MAX_FIX_GAP) fixes.delete(id);
    for (const [id, fix] of railFixes) if (at - fix.at > FLEET_MAX_AGE_MS) railFixes.delete(id);
    for (const r of Object.values(regions)) {
      if (!r) continue;
      r.hourly[bucket] = r.hourIds.size;
      if (r.peak.at === null || r.now > r.peak.count) r.peak = { count: r.now, at };
    }
    return true;
  }

  function serialize() {
    // Coordinates, route metadata and the key seed stay outside the public Stats snapshot.
    const places = (map: Map<string, Fix>) => [...map].map(([id, f]) => [id, f.lat, f.lon, f.at,
      ...(f.was ? [f.route ?? null, f.load ?? null, f.own ? 1 : 0, f.was] : f.own ? [f.route ?? null, f.load ?? null, 1] : f.load ? [f.route ?? null, f.load] : f.route ? [f.route] : [])]);
    return JSON.stringify({ public: snapshot(sourceAt ?? now), pending, fixes: places(fixes), fleetSeed, ...(fromMain && { fromMain }),
      railFixes: railFixes.size ? places(railFixes) : undefined,
      private: byKey(STATS_REGIONS, key => {
        const r = regions[key];
        return r && { miles: r.miles, hourIds: [...r.hourIds], dayIds: [...r.dayIds] };
      }) });
  }

  function restore(json: unknown, at = now) {
    if (typeof json !== 'string') return false;
    try {
      const saved = JSON.parse(json);
      const data = parseStats({ ...saved.public, yesterday: null, ghost: null, records: null });
      if (!data || 'state' in data || data.sourceAt > at + STATS_CLOCK_SKEW_MS || !Array.isArray(saved.pending)) return false;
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
        if (row.milesPartial !== undefined && typeof row.milesPartial !== 'boolean') return false;
        const totals = byKey(STATS_REGIONS, key => {
          const r = row.regions[key];
          if (r === null) return null;
          if (!r || !isCount(r.peak) || !isCount(r.distinct) || r.distinct < r.peak || !isCount(r.miles)
            || (r.peakAt !== null && !isCount(r.peakAt))) throw new Error('Invalid stats day');
          return { peak: r.peak, peakAt: r.peakAt, miles: r.miles, distinct: r.distinct };
        });
        days.push({ date: row.date, partial: row.partial, milesPartial: row.milesPartial ?? false, regions: totals });
      }
      regions = restored; lines = data.lines; pending = days; gaps = data.gaps;
      // A checkpoint from before places were saved has none, so its first answer still marks a miles restart.
      const places: unknown = saved.fixes;
      // Places saved during the main feed's turn before they were marked count as its own: at worst a few miles go uncounted.
      const restorePlaces = (map: Map<string, Fix>, rows: unknown) => {
        map.clear();
        if (!Array.isArray(rows)) return;
        for (const row of rows) {
          if (!Array.isArray(row)) continue;
          const [id, lat, lon, seen, route, savedLoad, own, was] = row, load = readLoad(savedLoad);
          if (typeof id === 'string' && id && Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180
            && Number.isSafeInteger(seen) && seen <= data.sourceAt) map.set(id, { lat, lon, at: seen, ...((own === 1 || saved.fromMain === true) && { own: true }), route: isFleetRoute(route) ? route : undefined, ...(load && { load }),
            ...readWas(was, seen, seen - FLEET_LIMIT_MS) });
        }
      };
      restorePlaces(fixes, places);
      restorePlaces(railFixes, saved.railFixes);
      fromMain = saved.fromMain === true;
      fleetSeed = typeof saved.fleetSeed === 'string' && /^[0-9a-f-]{36}$/.test(saved.fleetSeed) ? saved.fleetSeed : undefined;
      day = data.serviceDay; bucket = statsClock(data.sourceAt).bucket; sourceAt = data.sourceAt; since = data.since;
      milesRestartAt = data.milesRestartAt; restartPending = !Array.isArray(places);
      return true;
    } catch { return false; }
  }

  return { serviceDay: () => day,
    addVehicleRows, addVehicleAnswer: (bytes, at) => addVehicleRows(vehicleLocationRows(bytes), at), snapshot, fleet, fleet2, serialize, restore, finishedDays: () => structuredClone(pending),
    fork: () => createTally(now, countyAt, structuredClone({
      day, bucket, since, sourceAt, milesRestartAt, restartPending, regions, lines, pending, gaps, fixes, railFixes, fleetSeed, fromMain,
    })),
    markFinishedThrough: (date: string) => { pending = pending.filter(row => row.date > date); } };
}
