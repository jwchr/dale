import { localYmd, serviceTimeToInstant } from '../src/domain/time';

/** Collection diagnostics use only counts, times and short digests. The archive owns the responses. */
const MINUTE = 60_000, POLL = 30_000, DAY = 24 * 60 * MINUTE;
const HOLD = 3, PAIR_WINDOW = 2 * MINUTE, RIVER_HOLD = 30 * MINUTE;

export type FeedGroup = 'bus' | 'bus-alerts' | 'rail' | 'raildata' | 'busdv' | 'traffic' | 'weather';
interface FeedRule { group: FeedGroup; gap: number; empty?: 'always' | 'service'; digest?: true; onDemand?: true }
const busRt = { group: 'bus', gap: POLL, empty: 'always', digest: true } as const;
const railRt = { ...busRt, group: 'rail' } as const;
const busDv = { group: 'busdv', gap: POLL } as const;
const busDvPositions = { ...busDv, empty: 'service', digest: true } as const;
const railDv = { ...busDvPositions, gap: 3 * POLL } as const;
const busDvDaily = { ...busDv, gap: DAY } as const;
const railData = { group: 'raildata', gap: POLL } as const;
const traffic = { group: 'traffic', gap: MINUTE } as const;
const trafficRss = { ...traffic, gap: 5 * MINUTE } as const;
const weather = { group: 'weather', gap: MINUTE } as const;
// Whole bundles have a key too: an uncounted or malformed envelope is reported under that key.
export const FEED_RULES = {
  getVehiclePositions: busRt,
  getTripUpdates: busRt,
  getAlerts: { group: 'bus-alerts', gap: POLL },
  'rail-getVehiclePositions': railRt,
  'rail-getTripUpdates': railRt,
  'rail-getAlerts': { group: 'rail', gap: POLL },
  'raildata-poll': railData,
  'raildata-poll/getVehicleData': { ...railData, empty: 'always', digest: true },
  'raildata-poll/getTrainSchedule': railData,
  'raildata-poll/getStationMSG': { ...railData, gap: 60 * MINUTE },
  'raildata-getStationList': { ...railData, gap: DAY },
  'raildata-getStationSchedule': { ...railData, gap: DAY },
  'busdv-poll': busDv,
  'busdv-poll/getVehicleLocations:BUS': busDvPositions,
  'busdv-poll/getVehicleLocations:NLR': railDv,
  'busdv-poll/getVehicleLocations:HBLR': railDv,
  'busdv-poll/getVehicleLocations:RL': railDv,
  'busdv-poll/getBusDV': { ...busDv, gap: 2 * MINUTE, empty: 'service' },
  'busdv-poll/getTripStops': { ...busDv, gap: 15 * MINUTE, onDemand: true },
  'busdv-getLocations:BUS': { ...busDvDaily, empty: 'service' },
  'busdv-getLocations:NLR': { ...busDvDaily, empty: 'service' },
  'busdv-getLocations:HBLR': { ...busDvDaily, empty: 'service' },
  'busdv-getLocations:RL': { ...busDvDaily, empty: 'service' },
  'busdv-getBusRoutes:BUS': busDvDaily,
  'busdv-getBusRoutes:NLR': busDvDaily,
  'busdv-getBusRoutes:HBLR': busDvDaily,
  'busdv-getBusRoutes:RL': busDvDaily,
  'traffic-poll': traffic,
  'traffic-poll/crossingTimes': traffic,
  'traffic-poll/crossingAlerts': traffic,
  'traffic-poll/incidents': traffic,
  'traffic-poll/crossingIncidents': traffic,
  'traffic-poll/terminalIncidents': traffic,
  'traffic-poll/pathArrivals': traffic,
  'traffic-poll/pathAlerts': traffic,
  'traffic-poll/njtBusAdvisories': trafficRss,
  'traffic-poll/njtRailAdvisories': trafficRss,
  'traffic-poll/njtLightRailAdvisories': trafficRss,
  'traffic-poll/njtCustomerNotices': trafficRss,
  'traffic-poll/activeIncidents': trafficRss,
  'traffic-poll/activeCongestion': trafficRss,
  'traffic-poll/activeConstruction': trafficRss,
  'traffic-poll/activeWeather': trafficRss,
  'traffic-poll/activeSpecialEvents': trafficRss,
  'traffic-poll/plannedEvents': { ...traffic, gap: 15 * MINUTE },
  'weather-poll': weather,
  'weather-poll/alerts': weather,
  // Maximum gaps between answers of each kind in WeatherArchive's three-items-per-minute rotation.
  'weather-poll/observation': { ...weather, gap: 9 * MINUTE },
  'weather-poll/forecastHourly': { ...weather, gap: 8 * MINUTE },
  'weather-poll/gridData': { ...weather, gap: 8 * MINUTE },
} satisfies Record<string, FeedRule>;
export type FeedKey = keyof typeof FEED_RULES;
const feedKeys = Object.keys(FEED_RULES) as FeedKey[];
export const isCheckFeed = (key: string): key is FeedKey => Object.hasOwn(FEED_RULES, key);

type Mode = 'BUS' | 'NLR' | 'HBLR' | 'RL';
export interface TimedCount { at: number; count: number }
export interface CoverageAnswer { at: number; rows?: number; vehicles: number; railVehicles?: number; lightRail?: 'ok' | 'same-as-bus' | 'none' }
interface Repeat { at: number; rows: number; vehicles: number; repeats: number; same: number; runningAt?: number }
type CoverageChecks = Partial<Record<Mode, Repeat>>;
const MODES: readonly Mode[] = ['BUS', 'NLR', 'HBLR', 'RL'];
const streak = (previous: number, wrong: boolean) => wrong ? Math.min(HOLD, previous + 1) : 0;

export function checkCoverage(previous: CoverageChecks = {}, answers: Partial<Record<Mode, CoverageAnswer>> = {}): CoverageChecks {
  const next = { ...previous };
  for (const mode of MODES) {
    const answer = answers[mode], before = previous[mode];
    // The other rail modes retain their prior totals between their turns.
    if (!answer || answer.rows === undefined || answer.at <= (before?.at ?? -Infinity)) continue;
    next[mode] = { at: answer.at, rows: answer.rows, vehicles: answer.vehicles,
      repeats: streak(before?.repeats ?? 0, answer.rows > answer.vehicles),
      same: streak(before?.same ?? 0, mode !== 'BUS' && answer.lightRail === 'same-as-bus'),
      runningAt: (mode === 'BUS' ? answer.vehicles > 0 : answer.lightRail === 'ok') ? answer.at : before?.runningAt };
  }
  return next;
}

interface Pair { busDv: number; gtfsRt: number; gapPercent: number; minutesApart: number }
interface PairChecks { pending: TimedCount[]; gtfs: TimedCount[]; busAt?: number; run: number; latest: Pair | null }

export function checkBusPair(previous: PairChecks | undefined, bus: TimedCount | undefined, positions: TimedCount[], at: number): PairChecks {
  const next = { ...(previous ?? { busAt: undefined, run: 0, latest: null, pending: [], gtfs: [] }) };
  const pending = [...next.pending];
  if (bus && bus.at > (next.busAt ?? -Infinity)) {
    next.busAt = bus.at;
    pending.push(bus);
  }
  const gtfs = [...next.gtfs, ...positions];
  next.pending = [];
  for (const sample of pending) {
    let closest: TimedCount | undefined;
    let distance = PAIR_WINDOW;
    for (const position of gtfs) {
      const apart = Math.abs(position.at - sample.at);
      if (apart < distance || (closest && apart === distance && position.at < closest.at)) {
        closest = position;
        distance = apart;
      }
    }
    // The halfway positions answer can arrive after BUSDV2. Wait until a later save
    // could no longer beat the current candidate (or until the window expires).
    if (at < sample.at + distance) { next.pending.push(sample); continue; }
    if (!closest) continue;
    const larger = Math.max(sample.count, closest.count);
    const gap = Math.abs(sample.count - closest.count);
    next.latest = { busDv: sample.count, gtfsRt: closest.count, gapPercent: larger ? 100 * gap / larger : 0, minutesApart: distance / MINUTE };
    next.run = streak(next.run, gap * 5 > larger);
  }
  const firstPending = next.pending[0]?.at ?? at;
  next.gtfs = gtfs.filter(sample => sample.at > firstPending - PAIR_WINDOW);
  return next;
}

interface RiverResult { cars: number; trips: number; lowSince: number | null }
interface RiverChecks { answerAt?: number; latest: RiverResult | null; low: boolean }
export function scheduledRiverTrips(table: Readonly<Record<string, readonly number[]>>, at: number): number | null {
  const zone = 'America/New_York', date = localYmd(at, zone);
  const day = table[date];
  if (!day) return null;
  const midnight = serviceTimeToInstant(date, 0, zone, 'wall');
  return day[Math.floor((at - midnight) / (30 * MINUTE))] ?? null;
}

export function checkRiverLine(previous: RiverChecks | undefined, cars: TimedCount | undefined, trips: number | null, asked: boolean): RiverChecks {
  const before = previous ?? { latest: null, low: false };
  if (trips === null) return { answerAt: cars?.at ?? before.answerAt, latest: null, low: false };
  if (!cars || cars.at <= (before.answerAt ?? -Infinity)) {
    if (asked) return { answerAt: before.answerAt, latest: null, low: false };
    if (!before.latest || trips > 0) return before;
    return { answerAt: before.answerAt, latest: { cars: before.latest.cars, trips, lowSince: null }, low: false };
  }
  // A paused or rate-limited stretch is not evidence: the hold restarts when the last count is too old.
  const continuous = before.answerAt !== undefined && cars.at - before.answerAt <= HOLD * railDv.gap;
  const lowSince = trips > 0 && cars.count * 2 < trips ? (continuous ? before.latest?.lowSince : undefined) ?? cars.at : null;
  return { answerAt: cars.at, latest: { cars: cars.count, trips, lowSince },
    low: lowSince !== null && cars.at - lowSince >= RIVER_HOLD };
}

export interface FeedAnswer {
  at: number; records: number | null; digest?: string; emptyBody?: true; tooLarge?: true; invalid?: true; missed?: true;
}
export type FeedAnswers = Partial<Record<FeedKey, FeedAnswer>>;
export type FeedHealth = 'ok' | 'empty' | 'unreadable' | 'unchanged' | 'no-answer';
interface FeedCheck { since: number; last?: number; invalid: number; empty: number; missed?: number; digest?: string; changedAt?: number; health: FeedHealth }
type FeedChecks = Partial<Record<FeedKey, FeedCheck>>;

export function busDvInService(coverage: CoverageChecks = {}, bus: FeedAnswer | undefined, riverTrips: number | null, at: number) {
  const feeds = new Set<FeedKey>();
  // Other than the River Line yardstick, use observed running service so overnight
  // zeros cannot generate a BUSDV2 alert. Keep evidence through the three-answer hold,
  // plus one gap for processing delay and poll jitter.
  for (const mode of MODES) {
    const recentlyRunning = at - (coverage[mode]?.runningAt ?? -Infinity) <= (HOLD + 1) * (mode === 'BUS' ? busDv.gap : railDv.gap);
    const running = mode === 'BUS' ? (bus?.records ?? 0) > 0 || recentlyRunning
      : mode === 'RL' && riverTrips !== null ? riverTrips > 0
      : recentlyRunning;
    if (!running) continue;
    feeds.add(`busdv-poll/getVehicleLocations:${mode}`);
    feeds.add(`busdv-getLocations:${mode}`);
    feeds.add('busdv-poll/getBusDV');
  }
  return feeds;
}

export function checkFeeds(previous: FeedChecks = {}, answers: FeedAnswers, enabled: ReadonlySet<FeedGroup>,
  inService: ReadonlySet<FeedKey>, at: number, only?: FeedKey): FeedChecks {
  const next: FeedChecks = only ? { ...previous } : {};
  for (const feed of only ? [only] : feedKeys) {
    const rule: FeedRule = FEED_RULES[feed], before = previous[feed];
    const parent = feed.split('/')[0] as FeedKey;
    const uncountedBundle = parent !== feed && answers[parent]?.tooLarge ? answers[parent] : undefined;
    const answer = answers[feed] ?? (rule.onDemand ? undefined : uncountedBundle);
    if (!enabled.has(rule.group)) continue;
    if (rule.onDemand && !answer) { if (before) next[feed] = before; continue; }
    const state: FeedCheck = { ...(before ?? { since: at, invalid: 0, empty: 0 }), health: 'ok' };
    if (answer?.missed) {
      // Failed attempts break a pending streak. Confirmed flags clear on a readable answer.
      if (state.invalid < HOLD) state.invalid = 0;
      if (state.empty < HOLD) state.empty = 0;
      // On-demand requests may not run for hours, so they count failed attempts, not elapsed time.
      if (rule.onDemand) state.missed = streak(state.missed ?? 0, true);
    } else if (answer) {
      if (rule.onDemand) state.missed = 0;
      const invalid = !answer.tooLarge && !answer.emptyBody && (answer.invalid || answer.records === null);
      const zero = !invalid && !answer.tooLarge && (answer.emptyBody || answer.records === 0);
      const empty = zero && (rule.empty === 'always' || (rule.empty === 'service' && inService.has(feed)));
      state.invalid = streak(state.invalid, !!invalid);
      // A confirmed empty warning clears only on a readable answer with records, not when service evidence lapses.
      const records = !invalid && !answer.tooLarge && !zero;
      state.empty = !records && state.empty >= HOLD ? state.empty : streak(state.empty, !!empty);
      if (!invalid) state.last = answer.at;
      if (rule.digest && !invalid && !empty && answer.digest !== undefined) {
        if (state.digest !== answer.digest) state.changedAt = answer.at;
        state.digest = answer.digest;
      } else if (rule.digest) {
        delete state.digest;
        delete state.changedAt;
      }
    }
    const hold = HOLD * rule.gap;
    if (state.invalid >= HOLD) state.health = 'unreadable';
    else if (state.empty >= HOLD) state.health = 'empty';
    else if (rule.onDemand ? (state.missed ?? 0) >= HOLD : at - (state.last ?? state.since) >= hold) state.health = 'no-answer';
    else if (state.changedAt !== undefined && state.last !== undefined && state.last - state.changedAt >= hold) state.health = 'unchanged';
    next[feed] = state;
  }
  return next;
}

export interface DataCheckState { at?: number; coverage?: CoverageChecks; pair?: PairChecks; river?: RiverChecks; feeds?: FeedChecks }
export function riverLineTableExpired(lastDate: string | undefined, now: number) {
  return lastDate !== undefined && localYmd(now, 'America/New_York') > lastDate;
}

export function dataChecksStatus(state: DataCheckState = {}, riverTableExpired = false) {
  const flags: string[] = [];
  const busDvRepeats: Partial<Record<Mode, { rows: number; vehicles: number }>> = {};
  let repeats = false;
  for (const mode of MODES) {
    const count = state.coverage?.[mode];
    if (!count) continue;
    busDvRepeats[mode] = { rows: count.rows, vehicles: count.vehicles };
    repeats ||= count.repeats >= HOLD;
  }
  if (repeats) flags.push('busdv-repeats');
  for (const mode of MODES) if ((state.coverage?.[mode]?.same ?? 0) >= HOLD) flags.push(`lightrail-same-as-bus:${mode}`);
  if ((state.pair?.run ?? 0) >= HOLD) flags.push('bus-feeds-disagree');
  if (state.river?.low && !riverTableExpired) flags.push('river-line-low');
  const feeds: Partial<Record<FeedKey, FeedHealth>> = {};
  for (const feed of feedKeys) {
    const health = state.feeds?.[feed]?.health;
    if (!health) continue;
    feeds[feed] = health;
    if (health !== 'ok') flags.push(`feed-${health}:${feed}`);
  }
  const pair = state.pair?.latest, river = state.river?.latest;
  // This machine-readable health field stays outside the UI's displayed warning strings.
  return { at: state.at ?? null, flags, busDvRepeats, ...(riverTableExpired ? { riverLineTable: 'expired' as const } : {}),
    busDvVsGtfsRt: pair ? { busDv: pair.busDv, gtfsRt: pair.gtfsRt, gapPercent: pair.gapPercent, minutesApart: pair.minutesApart } : null,
    riverLine: river && !riverTableExpired ? { cars: river.cars, trips: river.trips, lowSince: river.lowSince } : null, feeds };
}
