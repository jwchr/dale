import { allowedOrigin, isDaleOrigin } from './origins';
import { isOwnAddress, ownAddress } from './own-address';
import { sha256Hex } from '../src/data/sha256';
import { parseRouteGeometry, MAX_GEOMETRY_BYTES } from '../src/domain/routeDistance';
import { parseRescueSchedule, RESCUE_SCHEDULE_MAX_BYTES } from '../src/domain/rescueSchedule';
import { packSchedule } from '../src/domain/packedSchedule';
import type { Dataset } from '../src/domain/types';
import { isServiceActive } from '../src/domain/schedule';
import { validServiceDate, validVehicleId, LIVE_MAX_AGE_MS, LIVE_SOURCE, type LiveBusSnapshot } from '../src/domain/liveBus';
import { LIVE_ANSWERED_AT_HEADER } from '../src/domain/serverClock.ts';
import { authenticate, loginBlocked, njtRequest, NjtError, RAW_RESPONSE_MAX_BYTES, recentLogins, safeNjtFailure, type Credentials } from './njt-client';
import { GateCollector } from './gate-collector';
import { NJT_REQUEST_LIMIT, reserveRequests, type RequestBudget } from './request-budget';
import { RailGtfsrt, newRailGtfsrtState, type RailGtfsrtState } from './rail-gtfsrt';
import { RailDataArchive, newRailDataState, type RailDataState } from './raildata-archive';
import { BOARD_GAP_MS, BusDvArchive, busDvCoverageStatus, isVehicleLocationRow, newBusDvState, type BusDvState, type PabtBoard } from './busdv-archive';
import type { DvRow } from './gates';
import { TrafficArchive, type TrafficState } from './traffic-archive';
import { ALERTS, WeatherArchive, weatherSourceName, type WeatherState } from './weather-archive';
import crossingDays from './crossing-days.json';
import { CrossingHistory } from './crossing-history';
import { LatestReadings, parseLatestReading, PATH_CHECKPOINT_KEY, savedKeys } from './latest-readings';
import { FORECAST_PATH, halfHourly, OLD_FORECAST_PATH } from '../src/domain/crossingForecast';
import { LATEST_PATH } from '../src/domain/latestReadings';
import { mainFeedRows } from './main-feed-rows';
import { createNormalizer, fitSaved, packPredictions, unpackPredictions, type NormalizedFeed } from './normalize';
import { createSecondFeed, secondPositions, withStandIns, type SecondFeedState } from './second-feed';
import { departureIndex, readWorkerDepartures, summarizeDepartures } from './departures';
import { BUSES_PATH, describeTrips, summarizeCorridorBuses } from '../src/domain/corridorBuses';
import { HistoryJournal, historyContextKey, HISTORY_INTERVAL_MS, nextPollAt, type HistoryStorage, type LimitJob, type LimitReason, type LimitStop } from './history-journal';
import { HistoryArchive, type HistoryBucket } from './history-archive';
import { RawArchive, newRawArchiveState, noteRawCheckFailure, rawBudgetPausesRail, startRailBudgetRetry, type RawArchiveState, type RawCheckPoll, type RawFeed, type RawResponse } from './raw-archive';
import { RawHeldStore, type RawHeldStorage } from './raw-held';
import { RawPacking, rawPackFeeds } from './raw-packing';
import { busDvInService, checkBusPair, checkCoverage, checkFeeds, checkRiverLine, dataChecksStatus, riverLineTableExpired, scheduledRiverTrips, type DataCheckState, type FeedGroup } from './data-checks';
import { riverLineTrips } from './generated/river-line-trips';
import { filterRegionRaw, readRegionRoutes } from './region-raw';
import { RideAlerts, RIDE_PATH, type RideEnv } from './ride-alerts';
import { RailBoards, RAIL_STATIONS } from './rail';
import { ArrivalConfidence } from './arrival-confidence';
import { WeatherDays } from './weather-days';
import { scheduleCopies } from './schedule-copy';
import { EarlierBuses, type EarlierRefusal } from './earlier-buses';
import { OwnerHistory, OWNER_HISTORY_PATH, ownerAuthorization, ownerQuery } from './owner-history';
import { tooManyRequests, type RateLimiter } from './read-limit';
import { parseEarlierQuery } from '../src/domain/earlierBuses';
import { ArrivalBackfill, BACKFILL_STEP_MS, type ArchiveReader } from './arrival-backfill';
import { TransitTrouble, readGhostRuns, readGhostSkippedDays, readTrouble, troubleNotReady } from './transit-trouble';
import { GhostBoardStore, type BoardIndexHealth } from './ghost-board-store';
import { ghostOriginBoards } from './ghost-rollup';
import { OWNER_ROUTES_PATH, ownerRoutesError, ownerRoutesQuery, privateOwnerHeaders, readOwnerRoutes } from './owner-routes';
import { STEP_MS } from './transit-trouble-archive';
import { METHOD_VERSION, TROUBLE_PATH } from './transit-trouble-summary';
import { parseConfidenceQuery } from '../src/domain/arrivalConfidence';
import { checkedWeather } from '../src/domain/comparableDays';
import { chargerRoutes, type ChargersEnv } from './chargers';
import { createEarthTiles, EARTH_ROOT, EARTH_TILES, earthHealth, earthRoot, type EarthEnv } from './earth';
import { ROAD_AHEAD_PATH, roadAhead, roadAheadHealth, type RoadAheadEnv } from './road-ahead';
import { createRoadTimesHandler, ROAD_PATH, roadTimesHealth, type RoutingEnv } from './road-times';
import { STATS_ESTIMATES_ACCEPT, STATS_PATH, STATS_TERMINAL_ACCEPT, STATS_TRAINS_ACCEPT, STATS_ZONE } from '../src/domain/stats';
import { localHour } from '../src/domain/time';
import { EstimateScore, estimateScoreHealth } from './estimate-score';
import { TrainLateness, TRAIN_LATENESS_FEED, trainLatenessHealth } from './train-lateness';
import { FLEET2_PATH, FLEET3_PATH, FLEET_CACHE_S, FLEET_PATH, FLEET_START_PATH, fleetMaxAgeMs } from '../src/domain/fleet';
import { StatsStore, STATS_OFF } from './stats-store';
import { readTrainPositions } from './train-fleet';
import { readSavedTrainUpdates, readTrainUpdates } from './live-trains';
import { freshTrainReading, LIVE_TRAINS_CACHE, LIVE_TRAINS_PATH, unavailableTrains, type LiveTrainReading } from '../src/domain/liveTrains';
import { freshPathReading, LIVE_PATH, unavailablePath } from '../src/domain/livePath';

const isForecastPath = (path: string) => path === FORECAST_PATH || path === OLD_FORECAST_PATH;
const isFleetPath = (path: string) => path === FLEET_PATH || path === FLEET2_PATH || path === FLEET3_PATH || path === FLEET_START_PATH;
const isRailTimesPath = (path: string) => path === LIVE_TRAINS_PATH || path === LIVE_PATH;
const isFleetOrRailTimesPath = (path: string) => isFleetPath(path) || isRailTimesPath(path);
const riverTableLastDate = Object.keys(riverLineTrips).sort().at(-1);
interface Storage extends Partial<HistoryStorage> {
  kv?: { put(key: string, value: unknown): void };
  get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void>;
  getAlarm?(): Promise<number | null>; setAlarm?(at: number): Promise<void>; deleteAlarm?(): Promise<void>;
}
interface State { storage: Storage; blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>; waitUntil?(work: Promise<unknown>): void }
interface Env extends Credentials, RideEnv, RoutingEnv, ChargersEnv, EarthEnv, RoadAheadEnv { PUBLIC_READS?: RateLimiter; LIVE_GATES?: string; RAW_ARCHIVE?: string; RAW_OVERFLOW?: string; RAW_PACKS?: string; RAIL_GTFSRT_RAW?: string; RAILDATA_RAW?: string; BUSDV_RAW?: string; SECOND_FEED_GPS?: string; TRAFFIC_RAW?: string; WEATHER_RAW?: string; HISTORY_COLLECTION?: string; HISTORY_CADENCE_TEST_UNTIL?: string; ARRIVAL_BACKFILL?: string; ARRIVAL_CONFIDENCE?: string; EARLIER_BUSES?: string; TRANSIT_TROUBLE?: string; OWNER_HISTORY_SECRET?: string; HISTORY_ARCHIVE?: HistoryBucket; FEED: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } } }
const OWNER_OVERFLOW_PROBE_PATH = '/v1/owner/raw-overflow-probe';
/** Internal only: the five-minute backup timer asks the feed object to restart a stopped alarm. The public router refuses it.
 * A Stats address with a query, because for five minutes after a deploy the feed object still runs the previous code:
 * that code refuses this one without asking NJ Transit, while an unknown path would start a poll (CodeRabbit on #540). */
const WAKE_PATH = STATS_PATH + '?wake=1';
/** Older than this, a missing alarm means the chain stopped; a running alarm (which also reads as none) polled just now. */
const WAKE_AFTER_MS = 120_000;
// URL.search is also empty for a bare question mark.
const hasQuery = (url: URL) => url.href.startsWith(url.origin + url.pathname + '?');
const FLEET_CACHE = `public, max-age=${FLEET_CACHE_S}, must-revalidate`;
async function overflowProbeDenied(request: Request, env: Env) {
  if (env.RAW_OVERFLOW !== 'enabled') return new Response(null, { status: 404, headers: privateOwnerHeaders });
  const denied = await ownerAuthorization(request, env.OWNER_HISTORY_SECRET);
  if (denied) return denied;
  if (request.headers.has('origin')) return ownerRoutesError('Origin not allowed', 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...privateOwnerHeaders, allow: 'POST' } });
  if (new URL(request.url).search) return ownerRoutesError('Invalid query', 400);
}
interface ConnectionFailures { authentication?: { code: string; at: number }; vehicles?: { code: string; at: number }; updates?: { code: string; at: number } }
interface SavedFeed extends NormalizedFeed { fetchedAt?: number; retainUntil?: number }
interface BusFeeds { vehicles: SavedFeed; updates: SavedFeed; ghostFixesOmitted?: true }
type SavedPabtBoard = PabtBoard & { dvRows?: { at: number; rows: DvRow[] } };
interface Saved { gateBudget?: RequestBudget; busBudget?: RequestBudget; railGtfsrt?: RailGtfsrtState; railData?: RailDataState;
  /** Private: holds BUSDV2's own token. Never exposed by any endpoint. */
  busDv?: BusDvState; traffic?: TrafficState; weather?: WeatherState; rawArchive?: RawArchiveState; transportVersion?: number; failures?: ConnectionFailures; feedVersion?: string; token?: { value: string; expiresAt: number }; authAt: number; authFailures?: number; authMints?: number[]; pollAt: number; historyAt?: number;
  dataChecks?: DataCheckState;
  lastLimit?: LimitStop;
  earlierRefusal?: EarlierRefusal;
  /** Buses from the BUSDV2 answer raw collection already asked for; set only while SECOND_FEED_GPS is on. */
  secondFeed?: SecondFeedState;
  /** Private ghost-bus board index health (timing only, no board rows or vehicle IDs). */
  ghostBoardHealth?: BoardIndexHealth & { rawCollector?: true; resetId?: string };
  /** The poll whose extra halfway bus positions answer was already tried (Jeff, Nov 27, 2026: "Yes, every 15 s"). */
  midPollAt?: number; vehicles?: SavedFeed; updates?: SavedFeed }
/** Raw-only bus alerts give up sooner than the live feeds' 15 seconds (Neon Nov26 e, #301 P2). */
const PABT_KEY = 'pabt-v1';
const ALERTS_SOURCE = weatherSourceName(ALERTS.kind, ALERTS.id);
const LIVE_TRAINS_KEY = 'live-trains-v1';
/** The Data page's newest readings (/v1/latest), saved so a restart does not blank the page. */
const GHOST_BOARD_HEALTH_RESET = 'ghost-board-health-reset-v1';
const ALERTS_TIMEOUT_MS = 8_000;
const unavailable = (): NormalizedFeed => ({ feed: { state: 'unavailable' }, observations: [], updates: [] });
const POLL_MS = HISTORY_INTERVAL_MS;
/** How long a rider's request waits for a slow NJ Transit answer while the last saved one is still fresh (B2).
 * Each saved answer keeps its own time, so the app shows its real age. NJ Transit itself may take 15 seconds. */
const RIDER_WAIT_MS = 2_500;
/** Bus positions change about every 15 seconds (Mac backup, Nov 27, 2026: report age p50 7 s, p90 13 s), so
 * saving them every 30 seconds lost about half the reports. One extra raw-only answer halfway between polls
 * (Jeff, Nov 27, 2026: "Yes, every 15 s"). Trip updates and everything else keep the 30-second pace. */
const MID_POSITIONS_MARGIN_MS = 2_000;
/** Private counting steps one wake may take. A halfway wake has about 13 seconds left; a step takes 2 to 5. */
const HISTORY_STEPS_PER_WAKE = 4;
/** Bus logins per rolling day. NJ Transit's RailData guide allows ten token calls a day; the bus guide's own
 * figure is not checked, so bus uses the same ten (Neon DEEP Nov 26: hourly retries alone allowed 24). */
// A successful fetch never refreshes the agency timestamps. Old retained data remains old.
const aged = (feed: NormalizedFeed, now: number) => ({ ...feed.feed, ...(feed.feed.timestamp && now - feed.feed.timestamp > LIVE_MAX_AGE_MS ? { state: 'stale' as const } : {}) });

function keepFresh(previous: SavedFeed | undefined, polled: SavedFeed, now: number): SavedFeed {
  // An answer that cannot be read is no newer than none at all.
  if ((polled.feed.state !== 'unavailable' && polled.feed.state !== 'invalid') || previous?.feed.timestamp === undefined) return polled;
  // Keep data only while the agency's own timestamp is under the live limit (Neon Dec03 e on #394):
  // a feed that was already lagging when fetched expires sooner, and a future-skewed agency clock
  // can never stretch retention past fetch time plus the limit.
  const retainUntil = Math.min(previous.fetchedAt ?? previous.feed.timestamp, previous.feed.timestamp) + LIVE_MAX_AGE_MS;
  return now < retainUntil ? { ...previous, retainUntil } : polled;
}

/** Each saved feed is unpacked once, however many riders read it. */
const unpackedFeeds = new WeakMap<SavedFeed, NormalizedFeed>();
function liveFeed(saved: SavedFeed | undefined, now: number): NormalizedFeed {
  // A read can cross the retention deadline before the next poll is due.
  if (!saved || (saved.retainUntil !== undefined && now >= saved.retainUntil)) return unavailable();
  let feed = unpackedFeeds.get(saved);
  if (!feed) unpackedFeeds.set(saved, feed = unpackPredictions(saved));
  return feed;
}

/** One private object serializes demand/alarm polling and token reuse. Collection is explicitly enabled by reviewed deployment. */
export function createFeedClass(ds: Dataset, fetchImpl: typeof fetch = fetch, clock = Date.now, region: unknown = null) {
  const normalize = createNormalizer(ds);
  const regionRoutes = readRegionRoutes(region, ds.meta.feedVersion);
  const describeTrip = describeTrips(ds), takeSecond = createSecondFeed(ds);
  let ghostTerminals: ReadonlySet<string> | undefined;
  return class Feed {
    private saved: Saved = { transportVersion: 2, feedVersion: ds.meta.feedVersion, authAt: 0, pollAt: 0 };
    private pending?: Promise<void>;
    private liveReady?: Promise<void>;
    private gates!: GateCollector;
    private budgetPending: Promise<unknown> = Promise.resolve();
    /** The halfway positions work in flight; a regular poll's archive capture waits for it (Codex and CodeRabbit on #327). */
    private midWork?: Promise<void>;
    private ready: Promise<void>;
    private ctx: State;
    private env: Env;
    private journal?: HistoryJournal;
    private archive?: HistoryArchive;
    private rawArchive?: RawArchive;
    private rawSaving = false;
    private rawStatus() {
      if (!this.rawArchive) return undefined;
      // A storage, budget or secret stop keeps its own reason; busRegion always shows the region state (Neon Nov25 k).
      const status = this.rawArchive.status();
      return { ...status, saving: this.rawSaving, busRegion: regionRoutes ? 'ready' as const : 'statewide' as const };
    }
    private wrongDataStatus() {
      const expired = this.env.BUSDV_RAW === 'enabled' && riverLineTableExpired(riverTableLastDate, clock());
      try { return dataChecksStatus(this.saved.dataChecks, expired); }
      catch { return dataChecksStatus(undefined, expired); }
    }
    private updateDataChecks(pollAt: number, at: number, checks: RawCheckPoll, coverage: ReturnType<typeof busDvCoverageStatus>, riverAsked: boolean) {
      const state = this.saved.dataChecks ??= {};
      const groups = new Set<FeedGroup>(['bus']);
      if (!regionRoutes) groups.add('bus-alerts');
      if (this.env.RAIL_GTFSRT_RAW === 'enabled') groups.add('rail');
      if (this.env.RAILDATA_RAW === 'enabled') groups.add('raildata');
      if (this.env.BUSDV_RAW === 'enabled') groups.add('busdv');
      if (this.env.TRAFFIC_RAW === 'enabled') groups.add('traffic');
      if (this.env.WEATHER_RAW === 'enabled') groups.add('weather');
      let riverTrips = null;
      try { state.coverage = checkCoverage(state.coverage, coverage ?? undefined); } catch { /* Collection is independent. */ }
      try {
        const bus = coverage?.BUS;
        state.pair = checkBusPair(state.pair, bus && { at: bus.at, count: bus.vehicles }, checks.positions, at);
      } catch { /* Collection is independent. */ }
      try {
        const river = coverage?.RL;
        const cars = river && river.at >= pollAt && river.railVehicles !== undefined ? { at: river.at, count: river.railVehicles } : undefined;
        riverTrips = scheduledRiverTrips(riverLineTrips, cars?.at ?? pollAt);
        state.river = checkRiverLine(state.river, cars, riverTrips, riverAsked);
      } catch { /* Collection is independent. */ }
      try {
        const service = busDvInService(state.coverage, checks.answers.getVehiclePositions, riverTrips, at);
        state.feeds = checkFeeds(state.feeds, checks.answers, groups, service, at);
      } catch { /* Collection is independent. */ }
      state.at = at;
    }
    private collectionError = false;
    private upstreamVehicleAttempts = 0;
    private rides?: RideAlerts;
    private rail: RailBoards;
    /** Newest Port Authority gate board, under its own storage key so 'state-v1' stays small (Neon Nov28 j). */
    private pabt?: SavedPabtBoard;
    /** "How sure are we?" aggregates (#91): derived counts only, folded from the private hot batches. */
    private confidence?: ArrivalConfidence;
    private earlier?: EarlierBuses;
    private backfill?: ArrivalBackfill;
    private trouble?: TransitTrouble;
    private trainLateness?: TrainLateness;
    private estimateScore?: EstimateScore;
    private busAfterTrains = false;
    private stats?: StatsStore;
    private ghostBoard?: GhostBoardStore;
    /**
     * When history collection's own alarm is due: exactly the time the alarm would hold with no ride. Ride
     * wakes share the one alarm but never move this, so collection, archive flush and prune keep their
     * schedule while a ride is active. With no ride the alarm itself holds it; while a ride is active or
     * pending it is also stored, so a restart keeps it.
     */
    private historyAt: number | null = null;
    /** When this Durable Object instance started, in memory only: /v1/status shows it so restarts can be counted (Dec 5 gate gaps). */
    private readonly bootedAt = clock();
    private readonly latest = new LatestReadings(this.noteLimit('latest-readings'));
    private crossingHistory?: CrossingHistory;
    private weatherDays?: WeatherDays;
    private trainUpdates?: LiveTrainReading;
    private storedTrainUpdates?: LiveTrainReading;
    private savingTrainUpdates = false;

    /** Kept in the saved relay state. It rides on that state's next normal save (every poll starts with one), so a refusal never
     *  adds a database write of its own. */
    private noteLimit(job: LimitJob) {
      return (reason: LimitReason, at: number) => {
        if (at >= (this.saved.lastLimit?.at ?? 0)) this.saved.lastLimit = { job, reason, at };
      };
    }
    private async limits(now: number) {
      let journal: ReturnType<HistoryJournal['limits']> | undefined, earlierSuccess: number | undefined;
      try { journal = this.journal?.limits(now); } catch { /* Collection health still answers. */ }
      try { earlierSuccess = this.earlier?.lastSuccessAt(); } catch { /* The projection is unreadable. */ }
      const raw = this.saved.rawArchive?.lastLimit;
      const rawLimit = raw && { job: 'raw-archive' as const, reason: raw.reason, at: raw.at };
      const lastLimit = [rawLimit, journal?.lastLimit, this.saved.lastLimit]
        .reduce<LimitStop | undefined>((last, event) => event && (!last || event.at >= last.at) ? event : last, undefined);
      const earlier = this.saved.earlierRefusal, dropped = journal?.droppedBatches;
      return {
        lastBoardIndexFailureAt: this.ghostBoard?.lastOwnFailureAt ?? null,
        lastBoardUnansweredAt: this.ghostBoard?.lastUnansweredAt ?? null,
        earlierBuses: { lastSuccessAt: earlierSuccess ?? null, lastRefusal: earlier ? { reason: earlier.reason, at: earlier.at } : null },
        droppedBatches: { count: dropped?.count ?? 0, lastAt: dropped?.lastAt ?? null },
        roadTimes: await roadTimesHealth(this.env),
        ...(this.env.GOOGLE_TILES_KEY && { earth: await earthHealth(this.env) }),
        ...(this.env.TOMTOM_KEY && { roadAhead: await roadAheadHealth(this.env) }),
        lastLimit: lastLimit ? { job: lastLimit.job, reason: lastLimit.reason, at: lastLimit.at } : null,
      };
    }
    constructor(ctx: State, env: Env) {
      this.ctx = ctx; this.env = env;
      // Live trains (#80) keep their own token and pace; they never trigger a bus refresh.
      this.rail = new RailBoards(ctx.storage, env, fetchImpl, clock);
      this.ready = ctx.blockConcurrencyWhile(async () => {
        const stored = await ctx.storage.get<Saved>('state-v1');
        this.pabt = await ctx.storage.get<SavedPabtBoard>(PABT_KEY);
        // Readings keep their own receivedAt, so the page shows their true age after a restart.
        // One saved answer at a time, so at most one unchecked answer is in memory at once (Codex on #530).
        const restoredAt = clock();
        for (const key of savedKeys()) {
          try { this.latest.restore(new Map([[key, await ctx.storage.get(key)]]), restoredAt); }
          catch { /* An unreadable saved answer only means that feed fills again when it answers. */ }
        }
        try { this.trainUpdates = this.storedTrainUpdates = readSavedTrainUpdates(await ctx.storage.get(LIVE_TRAINS_KEY)); }
        catch { /* Live trains fill again on the next good poll. */ }
        if (stored && Number.isFinite(stored.authAt) && Number.isFinite(stored.pollAt)) {
          const failure = stored.failures?.authentication;
          // A login cut off mid-call left its time but neither a token nor a failure record (Neon, #486).
          // A token the feeds refused was dropped on purpose; it keeps the one-hour wait, not the failed-login ladder (Neon, #486).
          const legacyRefused = !stored.token && (stored.failures?.vehicles?.code === 'access-denied' || stored.failures?.updates?.code === 'access-denied');
          const failedLastLogin = (failure?.at === stored.authAt && failure.code !== 'authentication-cooldown' && failure.code !== 'request-ceiling')
            || (stored.authAt > 0 && !legacyRefused && (!stored.token || stored.authAt >= stored.token.expiresAt));
          this.saved = {
            ...stored, transportVersion: 2, feedVersion: ds.meta.feedVersion,
            authFailures: stored.authFailures ?? (failedLastLogin ? 1 : 0),
            ...(stored.feedVersion === ds.meta.feedVersion ? {} : { vehicles: undefined, updates: undefined }),
            ...(stored.feedVersion === ds.meta.feedVersion && env.SECOND_FEED_GPS === 'on' ? {} : { secondFeed: undefined }),
          };
          // Legacy redirect:'error' failed during workerd Request construction, before any
          // NJ Transit request. Release only that known failure once; preserve real denials,
          // valid tokens, the global poll pace and every failure from the fixed transport.
          if (stored.transportVersion === undefined && !stored.token && failure?.code === 'network-error') {
            this.saved.authAt = 0;
            this.saved.authFailures = 0;
          }
          if (stored.transportVersion !== 2) await ctx.storage.put('state-v1', this.saved);
        }
        this.gates = new GateCollector(ds, ctx.storage, env, (count) => this.reserveGate(count), fetchImpl, clock, () => this.gateWrites(3, clock()));
        await this.gates.load();
        const dvRows = this.pabt?.dvRows;
        // A damaged saved board must never stop the Worker from starting; it is simply not used.
        if (dvRows && Array.isArray(dvRows.rows) && Number.isFinite(dvRows.at)) {
          try { this.gates.ingestBoard(dvRows.rows, dvRows.at); } catch { /* ignore a corrupt saved board */ }
        }
        if (ctx.storage.sql && ctx.storage.transactionSync && ctx.storage.getAlarm && ctx.storage.setAlarm && ctx.storage.deleteAlarm) {
          this.rawSaving = env.RAW_ARCHIVE === 'enabled';
          const reader = env.HISTORY_ARCHIVE as (HistoryBucket & Partial<ArchiveReader>) | undefined;
          const boardEnabled = env.HISTORY_COLLECTION === 'enabled' && env.TRANSIT_TROUBLE === 'on'
            && this.rawSaving && env.BUSDV_RAW === 'enabled' && typeof reader?.list === 'function';
          const priorBoardHealth = this.saved.ghostBoardHealth;
          if (!boardEnabled && priorBoardHealth) {
            // Invalidate coverage before journal setup, independently of any state-v1 write failure.
            delete this.saved.ghostBoardHealth;
            await ctx.storage.put(GHOST_BOARD_HEALTH_RESET, crypto.randomUUID()).catch(() => {});
            const save = () => ctx.storage.put('state-v1', this.saved);
            await save().catch(save).catch(() => {});
          }
          // Locked-phone stop alerts (#176 step C) keep their short-lived rides in the same SQLite storage.
          try { this.rides = new RideAlerts(ctx.storage as HistoryStorage, ds, { snapshot: (...a) => this.snapshot(...a), arm: (changed) => this.arm(changed) }, clock, fetchImpl); }
          catch { this.rides = undefined; }
          try {
            const contextKey = await historyContextKey(ds);
            this.journal = new HistoryJournal(ctx.storage as HistoryStorage, ds, contextKey, env.EARLIER_BUSES === 'public');
            if (env.EARLIER_BUSES === 'public') {
              try {
                const note = this.noteLimit('earlier-buses');
                this.earlier = new EarlierBuses(ctx.storage as HistoryStorage, ds, contextKey, refusal => {
                  this.saved.earlierRefusal = refusal;
                  if (refusal.reason !== 'error' && refusal.reason !== 'future-batch') note(refusal.reason, refusal.at);
                });
              } catch { this.saved.earlierRefusal = { reason: 'error', at: clock() }; }
            }
            // Derived aggregates never stop collection: a failure here only leaves the endpoint unavailable.
            try {
              const journal = this.journal;
              this.crossingHistory = new CrossingHistory(ctx.storage as HistoryStorage, (units, at) => journal.reserveSpareWrites(units, at), this.noteLimit('crossing-history'), crossingDays);
            } catch { this.crossingHistory = undefined; }
            try {
              const journal = this.journal;
              this.weatherDays = new WeatherDays(ctx.storage as HistoryStorage, (units, at) => journal.reserveSpareWrites(units, at), this.noteLimit('arrival-history'));
            } catch { this.weatherDays = undefined; }
            try {
              this.confidence = new ArrivalConfidence(ctx.storage as HistoryStorage, ds, contextKey, this.noteLimit('arrival-history'), undefined,
                typeof reader?.get === 'function' ? scheduleCopies(ctx.storage as HistoryStorage, reader as ArchiveReader, this.noteLimit('arrival-history')) : undefined);
              if (env.HISTORY_COLLECTION === 'enabled' && env.ARRIVAL_BACKFILL && typeof reader?.list === 'function' && typeof reader.get === 'function')
                this.backfill = new ArrivalBackfill(ctx.storage as HistoryStorage, this.confidence, reader as ArchiveReader, ds, contextKey, env.ARRIVAL_BACKFILL, Date.now, this.noteLimit('arrival-history'));
            } catch { this.confidence = undefined; this.backfill = undefined; }
            this.journal.setEnabled(env.HISTORY_COLLECTION === 'enabled', clock());
            this.journal.setCadenceTest(env.HISTORY_CADENCE_TEST_UNTIL, clock());
            if (env.HISTORY_COLLECTION === 'enabled' && this.rawSaving && env.BUSDV_RAW === 'enabled' && env.HISTORY_ARCHIVE) {
              const at = clock();
              this.stats = new StatsStore(ctx.storage as Storage & HistoryStorage, this.journal, at, env.HISTORY_ARCHIVE, env.TRANSIT_TROUBLE === 'on', this.noteLimit('stats'),
                now => this.confidence?.terminalStats(now, day => this.weatherDays?.on(day, now) ?? checkedWeather(day) ?? 'unknown'));
              await this.stats.restore(at).catch(() => { /* An unavailable checkpoint never stops collection. */ });
            }
            // A reset can happen before refresh persists its cache. The durable
            // attempt reservation remains the conservative shared pace anchor.
            this.saved.pollAt = Math.max(this.saved.pollAt, this.journal.status(clock()).lastAttemptAt ?? 0);
            const packFeeds = rawPackFeeds(env.RAW_PACKS);
            const packing = ctx.storage.kv && env.HISTORY_ARCHIVE && env.HISTORY_COLLECTION === 'enabled'
              ? new RawPacking(ctx.storage as RawHeldStorage, packFeeds,
                (units, now, keep) => this.journal!.reserveSpareWrites(units, now, keep),
                (rawArchive, manifest) => {
                  const saved = { ...this.saved, rawArchive };
                  const busDv = this.heldBoardPoll(manifest);
                  if (busDv) {
                    saved.busDv = { ...busDv };
                    delete saved.busDv.boardPendingAt;
                  }
                  ctx.storage.kv!.put('state-v1', saved);
                }, clock, manifest => {
                  const busDv = this.heldBoardPoll(manifest);
                  if (busDv) delete busDv.boardPendingAt;
                })
              : undefined;
            if (env.HISTORY_ARCHIVE && env.HISTORY_COLLECTION === 'enabled') {
              this.archive = new HistoryArchive(ctx.storage as HistoryStorage, this.journal, env.HISTORY_ARCHIVE, this.noteLimit('tidy-archive'));
              if (env.TRANSIT_TROUBLE === 'on' && typeof reader?.list === 'function') {
                if (boardEnabled) {
                  const boardResetId = await ctx.storage.get<string>(GHOST_BOARD_HEALTH_RESET).catch(() => null);
                  // Older checkpoints could have started the clock with raw collection off.
                  const health = this.saved.ghostBoardHealth = priorBoardHealth?.rawCollector && boardResetId !== null
                    && priorBoardHealth.resetId === boardResetId
                    ? priorBoardHealth : { since: clock(), failures: [], rawCollector: true, resetId: boardResetId ?? undefined };
                  this.ghostBoard = new GhostBoardStore(ctx.storage as HistoryStorage,
                    (units, now, keep) => this.journal!.reserveSpareWrites(units, now, keep), health);
                  ghostTerminals ??= ghostOriginBoards(ds);
                  this.recoverBusDvPoll();
                  if (health !== priorBoardHealth) await ctx.storage.put('state-v1', this.saved).catch(() => {});
                }
                const ghost = this.ghostBoard && { ds, board: this.ghostBoard, bucket: env.HISTORY_ARCHIVE, archive: this.archive };
                this.trouble = new TransitTrouble(ctx.storage as HistoryStorage, this.journal, reader as HistoryBucket & ArchiveReader, ghost, this.noteLimit('transit-trouble'), packing && ((from, to) => packing.holds('busdv-poll', from, to)));
                this.trainLateness = new TrainLateness(ctx.storage as HistoryStorage, this.journal, reader as HistoryBucket & ArchiveReader,
                  this.archive, this.noteLimit('train-lateness'),
                  (from, to) => !!packing?.holds(TRAIN_LATENESS_FEED, from, to) || !!held?.hasOverflowBetween(TRAIN_LATENESS_FEED, from, to)
                    || [...this.saved.rawArchive?.pending ?? [], ...this.saved.rawArchive?.stuck ?? []].some(({ manifest: { feed, receivedAt } }) =>
                      feed === TRAIN_LATENESS_FEED && receivedAt >= from && receivedAt <= to));
                const { trouble } = this;
                // Without the saved estimates (the journal keeps them only then) there is nothing to score.
                if (env.EARLIER_BUSES === 'public') this.estimateScore = new EstimateScore(ctx.storage as RawHeldStorage, this.journal, reader as HistoryBucket & ArchiveReader,
                  this.archive, trouble.archive, this.noteLimit('estimate-score'), (from, to) => trouble.hasUnarchived(from, to));
              }
            }
            // Statewide raw saving shares the 39 GB archive guard (D79) with corridor history, behind a
            // corridor reserve (D78), so it is opt-in (Jeff, Nov 24, 2026): until RAW_ARCHIVE is 'enabled',
            // no bus or rail original is saved. Turned off, it still drains: interrupted saves get their
            // manifests and open hourly ledgers close, without saving anything new.
            const rawState = this.saved.rawArchive;
            const held = this.archive && env.HISTORY_ARCHIVE
              ? new RawHeldStore(ctx.storage as RawHeldStorage, (units, now) => this.journal!.reserveRawWrites(units, now)) : undefined;
            const draining = packing?.hasTables || held?.hasOverflowEntries() || (rawState && (rawState.pending.length || rawState.stuck?.length || Object.keys(rawState.ledgers).length));
            if (this.archive && env.HISTORY_ARCHIVE && (this.rawSaving || draining)) {
              this.saved.rawArchive ??= newRawArchiveState();
              this.rawArchive = new RawArchive(this.saved.rawArchive, this.archive, env.HISTORY_ARCHIVE,
                () => ctx.storage.put('state-v1', this.saved), this.ghostBoard && {
                  save: (rows, now) => this.ghostBoard!.save(rows, now) === 'saved',
                  failed: receivedAt => { this.ghostBoard!.failed(receivedAt); },
                  prepare: (rows, now) => this.ghostBoard!.prepareLiveSave(rows, now),
                  committed: () => this.ghostBoard!.committed(),
                }, held, env.RAW_OVERFLOW === 'enabled', packing);
            }
            if (env.HISTORY_COLLECTION === 'enabled') {
              // A halfway bus positions alarm is not the history time, so a ride starting after a restart cannot
              // run history 15 seconds early (Neon Nov27 b), even when the alarm was set late or moved by a clamp (Neon Nov27 c).
              // With gates on, the alarm may be a gate alarm, so the history time comes from the journal (arm below sets it).
              const alarm = this.rideWake() === null && env.LIVE_GATES !== 'enabled' ? await ctx.storage.getAlarm() : null;
              this.alarmArmedAt = alarm ?? undefined;
              this.historyAt = this.rideWake() !== null ? this.saved.historyAt ?? null : this.halfwayAlarm(alarm, clock()) ? null : alarm;
            }
            // With collection off, an alarm runs only while a ride or live gates need checking; arm() keeps a gate alarm already set (Neon Nov28 f, #296).
            if (env.HISTORY_COLLECTION !== 'enabled' && this.rideWake() === null && env.LIVE_GATES !== 'enabled') {
              if (await ctx.storage.getAlarm() !== null) await ctx.storage.deleteAlarm();
            } else await this.arm();
          } catch { this.collectionError = true; }
        } else if (env.HISTORY_COLLECTION === 'enabled') this.collectionError = true;
        if (env.LIVE_GATES === 'enabled') await this.arm();
      });
    }
    /** When rides next need the alarm: the global poll pace while one is active; null with no ride. */
    private rideWake(): number | null {
      try { return this.rides?.nextWake(nextPollAt(this.saved.pollAt)) ?? null; } catch { return null; }
    }
    /**
     * When the next history run is due, by the same rule as with no ride: the earliest due time asked for since
     * the last history run. A later call can only keep or bring it forward, so fixing it before a ride's pushes
     * means slow pushes never make it later. Stored while a ride is active, so a restart keeps it.
     */
    private async planHistory(rideAt: number | null): Promise<number | null> {
      if (!this.journal || this.env.HISTORY_COLLECTION !== 'enabled') return null;
      const due = this.journal.status(clock()).nextAttemptAt, desired = due === null ? null : Math.max(clock() + 1000, due);
      const history = desired === null ? this.historyAt : this.historyAt === null ? desired : Math.min(this.historyAt, desired);
      this.historyAt = history;
      if (rideAt !== null && (this.saved.historyAt ?? null) !== history) {
        this.saved.historyAt = history ?? undefined;
        await this.ctx.storage.put('state-v1', this.saved);
      }
      return history;
    }
    /** Whether a poll at `at` would still hold the next one back when the history run is due. */
    private holdsBack(at: number, history: number): boolean {
      return nextPollAt(at, this.journal?.intervalMs(at)) > history;
    }
    private alarmArmedAt?: number;
    private async arm(ridesChanged = false) {
      const collecting = !!this.journal && this.env.HISTORY_COLLECTION === 'enabled', rideAt = this.rideWake();
      if (!this.ctx.storage.getAlarm || !this.ctx.storage.setAlarm) return;
      // Collection off and no ride: no alarm, so nothing polls NJ Transit in the background.
      if (!collecting && rideAt === null && this.env.LIVE_GATES !== 'enabled') {
        if (ridesChanged && this.ctx.storage.deleteAlarm && await this.ctx.storage.getAlarm() !== null) await this.ctx.storage.deleteAlarm();
        this.alarmArmedAt = undefined;
        return;
      }
      const history = await this.planHistory(rideAt);
      // A ride check whose poll would hold back the history run waits for that run instead.
      let next = rideAt;
      if (history !== null) next = rideAt === null || this.holdsBack(Math.max(rideAt, clock() + 1000), history) ? history : Math.min(history, rideAt);
      // With no ride, the extra halfway bus positions answer wakes the alarm first; a ride keeps the 30-second pace.
      const mid = rideAt === null && next !== null ? this.midPositionsAt(clock()) : null;
      if (mid !== null && next !== null && mid < next) next = mid;
      if (this.env.LIVE_GATES === 'enabled') next = next === null ? clock() + 60_000 : Math.min(next, clock() + 60_000);
      if (next !== null) {
        const desired = Math.max(clock() + 1000, next), existing = await this.ctx.storage.getAlarm();
        // Moved later only when rides changed, so an ended ride leaves no early alarm behind.
        if (existing === null || existing > desired || (ridesChanged && existing < desired)) {
          await this.ctx.storage.setAlarm(desired);
          this.alarmArmedAt = desired;
        } else this.alarmArmedAt = existing;
      }
    }
    private poll(background = false, forRides = false) {
      // One reading for the whole start: a millisecond between two would put the journal and the pace on different half minutes.
      const now = clock();
      if (!this.pending && now >= nextPollAt(this.saved.pollAt, this.journal?.intervalMs(now))) {
        let attempt: number | undefined;
        // A ride's poll never starts a history attempt: collection runs only on its own schedule.
        try { attempt = forRides ? undefined : this.journal?.beginAttempt(now); } catch { this.collectionError = true; }
        // A paused/disabled collector must not start upstream work on its own. An active ride
        // may, at the same global pace (pollAt above) as a demand read from an open app.
        if (background && attempt === undefined && !forRides) return false;
        let markLiveReady!: () => void;
        this.liveReady = new Promise<void>(resolve => { markLiveReady = resolve; });
        this.pending = (async () => {
          const beforeVehicleAttempts = this.upstreamVehicleAttempts;
          const polled = await this.refresh(markLiveReady, now);
          if (attempt !== undefined) {
            try {
              const savedAt = clock();
              // The tidy copy keeps its own size limit and the nearest trips, as before; the raw originals hold every prediction.
              this.journal!.complete(attempt, polled.vehicles, savedAt, fitSaved(polled.updates, savedAt),
                this.upstreamVehicleAttempts > beforeVehicleAttempts, polled.ghostFixesOmitted,
                withStandIns(polled.vehicles, secondPositions(this.saved.secondFeed), savedAt).observations.filter(o => o.via === 'busdv2'));
              this.collectionError = false;
            }
            catch { this.collectionError = true; }
          }
        })().finally(() => {
          // A failure before the snapshot must still release readers.
          markLiveReady();
          this.liveReady = undefined;
          this.pending = undefined;
        });
        return true;
      }
      return false;
    }
    /** With nothing saved that is still fresh when the limit ends, a rider waits for the whole answer: an empty or
     * stale one would be worse than a slow one. One fresh feed is enough: a feed that fails once keeps its last
     * answer (keepFresh), so a missing one has been failing for two minutes, and waiting on it would slow every read. */
    private riderWait(): Promise<void> | undefined {
      const atLimit = clock() + RIDER_WAIT_MS;
      const fresh = (feed: SavedFeed | undefined) => aged(liveFeed(feed, atLimit), atLimit).state === 'ok';
      if (!fresh(this.saved.vehicles) && !fresh(this.saved.updates)) return this.liveReady;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, RIDER_WAIT_MS); });
      return Promise.race([this.liveReady, limit]).finally(() => clearTimeout(timer));
    }
    async alarm(): Promise<void> {
      this.alarmArmedAt = undefined;
      await this.ready;
      const collecting = this.env.HISTORY_COLLECTION === 'enabled', rideAt = this.rideWake();
      if (!collecting && rideAt === null && this.env.LIVE_GATES !== 'enabled') return;
      // History runs (collection, archive flush, prune) only at their own due time, exactly as with no ride:
      // an alarm that fired for a ride leaves them alone, and a ride never makes them later. With no ride the
      // alarm is only ever the history alarm (arm moves a ride's leftover alarm when rides change), as before.
      // A halfway wake (no ride, the history run not yet due) only saves bus positions: no flush, prune or folds.
      const half = collecting && rideAt === null && this.midPositionsDue(clock());
      // A halfway wake that arrives too late (within 2 seconds of the next poll) is not gated here: the journal's
      // due time cannot gate history work, because at the storage limit it always reads an hour ahead, so the
      // late wake runs one extra flush and prune pass and its poll waits for the pace (CodeRabbit on #327).
      // With gates on, the alarm also fires every minute for gates, so history waits for its own time (Neon review #296).
      const onlyHistory = rideAt === null && this.env.LIVE_GATES !== 'enabled';
      const collect = !half && collecting && (onlyHistory || !this.journal || this.historyAt === null || this.historyAt <= clock());
      // Gates run beside history, so a slow DepartureVision board never delays a history poll; gate failures
      // never interrupt the G2 collector or archive. Reads never invoke this.
      const troubleStarted = (half || collect) && this.trouble ? clock() : undefined;
      const spare = (units: number, now: number, keep?: number) => this.journal?.reserveSpareWrites(units, now, keep) ?? false;
      // Private steps this wake has taken: the running redo's one after a poll, then the counting and the redo below.
      let steps = 0;
      const gatesRun = this.gates.poll().catch(() => { /* the next paced alarm retries */ });
      try {
        if (half) {
          // With no ride the history time is recomputed from the journal, so a restart that read this
          // halfway alarm as the history time cannot run history early.
          this.historyAt = null;
          await this.midPositions();
        }
        else if (collect) {
          this.historyAt = null;
          this.poll(true);
          await this.pending;
          if (this.archive) await this.archive.flush(clock());
          // Cleanup never stops the derived work below (Neon DEEP Nov 26); it retries at the next run.
          try { this.journal?.pruneVerified(clock()); } catch { /* rows stay until proven saved */ }
          // Derived work last, from spare write margin only; it never throws into collection.
          // A failed prune loses no sighting, so it does not mark any day partial.
          try { this.ghostBoard?.prune(clock()); } catch { /* retried next minute */ }
          try { this.earlier?.fold(clock(), spare); } catch { /* independent derived work */ }
          try { await this.confidence?.foldAll(clock(), spare); } catch { /* counted inside */ }
          try { this.confidence?.noteToday(clock(), spare); } catch { /* counted inside */ }
          try { if (this.archive && await this.backfill?.step(clock(), spare)) steps++; } catch { /* counted inside */ }
        }
      }
      finally {
        try {
          // Ride checks never throw into collection; they piggyback on the poll above when it ran. The next
          // history run is fixed first, so the time a ride's pushes take never moves it, and the rides stop
          // starting new checks once it is due (the rest are checked first at the next alarm).
          if (rideAt !== null) {
            let deadline: number | null = null;
            try { deadline = await this.planHistory(rideAt); } catch { /* arm below retries and throws if storage is failing */ }
            await this.watchRides(deadline);
          }
          // Normal feed failures are persisted gaps. Unexpected storage/alarm errors
          // still throw so the platform's bounded retries remain available.
          await this.arm(rideAt !== null);
          // Gates are awaited last, so a slow board never delays ride alerts or the next alarm (CodeRabbit #296).
        } finally { await gatesRun; }
      }
      if (troubleStarted !== undefined && this.trouble && this.journal) {
        try {
          const alarmAt = await this.ctx.storage.getAlarm?.();
          const now = clock(), interval = this.journal.intervalMs(now);
          // The next normal wake is already scheduled, including a possible halfway positions wake.
          if (alarmAt != null && now - troubleStarted <= interval / 2) {
            // Steps are limited per day, so each should get its full time. A poll often leaves only 2 seconds before the
            // halfway wake, so it leaves the step to that wake. With no halfway wake next, a poll has the time itself.
            // An old day that moved goes on in the same wake, in whole steps only, so the next answer is never late.
            while (steps < HISTORY_STEPS_PER_WAKE) {
              const at = clock(), left = alarmAt - at - 1_000;
              if (left < STEP_MS && !(half && !steps)) break;
              steps++;
              if (!await this.historyRollupTurn(this.trouble, at, left)) break;
            }
            // Time the counting left goes to the late-bus redo (Dec 27, 2026), whole steps only: at one step per poll it
            // needed about 6 hours to read the archive once.
            for (; this.archive && this.backfill && steps < HISTORY_STEPS_PER_WAKE; steps++) {
              const at = clock();
              if (alarmAt - at - 1_000 < BACKFILL_STEP_MS || !await this.backfill.step(at, spare)) break;
            }
          }
        } catch { /* Derived work cannot change collection or cause an alarm retry. */ }
      }
    }
    /** True when the bus job can use another step at once. The train count and the estimate score keep their own pace. */
    private async historyRollupTurn(bus: TransitTrouble, now: number, left: number): Promise<boolean> {
      const trains = this.trainLateness;
      if (trains?.hasWork(now)) {
        if (bus.newestDayDone(now)) { await trains.step(now, left); return false; }
        if (localHour(now, STATS_ZONE) >= 12 && !this.busAfterTrains) {
          this.busAfterTrains = true;
          await trains.step(now, left);
          return false;
        }
      }
      this.busAfterTrains = false;
      // After the trains, and only once the newest bus day is done: an unfinished recount keeps the most working space.
      const estimates = this.estimateScore;
      if (estimates?.hasWork(now) && bus.newestDayDone(now)) { await estimates.step(now, left); return false; }
      return bus.step(now, left);
    }
    private async watchRides(deadline: number | null) {
      const rides = this.rides;
      if (!rides) return;
      try {
        rides.purge(clock());
        if (rides.activeCount() === 0) return;
        // Too close to the history run, the ride waits for that run's poll (see arm) and checks the latest data.
        const now = clock(), history = this.env.HISTORY_COLLECTION === 'enabled' ? this.historyAt : null;
        if (history === null || (history > now && !this.holdsBack(now, history))) {
          this.poll(true, true);
          await this.pending;
        }
        await rides.watch(this.env, deadline);
      } catch { /* A failed ride check is retried on the next alarm; it never reveals a ride. */ }
    }
    /** Bus positions for riders: the main feed, plus second-feed positions for trips and buses it has stopped listing.
     * History, arrival samples and the status counts keep reading the main feed alone. */
    private riderVehicles(now: number): NormalizedFeed {
      return withStandIns(liveFeed(this.saved.vehicles, now), secondPositions(this.saved.secondFeed), now);
    }
    /** The /v1/live answer for one trip instance and optional locked vehicle, from the latest poll. */
    private snapshot(trip: string, date: string, vehicle: string | null, now: number): LiveBusSnapshot {
      const id = `${trip}@${date}`, vehicles = this.riderVehicles(now), updates = liveFeed(this.saved.updates, now);
      const candidates = updates.updates.filter((u) => u.tripInstanceId === id).sort((a, b) => b.observedAt - a.observedAt);
      const update = candidates.length === 1 ? candidates[0] : undefined;
      // Keep distinct buses and reassignment evidence, but never choose an arbitrary
      // coordinate when a trip/vehicle has conflicting fixes at its newest timestamp.
      const groups = new Map<string, (typeof vehicles.observations)>();
      for (const point of vehicles.observations) {
        if (point.tripInstanceId !== id && point.vehicleId !== vehicle) continue;
        const key = JSON.stringify([point.tripInstanceId, point.vehicleId]), previous = groups.get(key);
        if (!previous || point.observedAt > previous[0]!.observedAt) groups.set(key, [point]);
        else if (point.observedAt === previous[0]!.observedAt) previous.push(point);
      }
      let conflictingGPS = false;
      const qualified: (typeof vehicles.observations) = [];
      for (const points of groups.values()) {
        const signatures = new Set(points.map(p => JSON.stringify([p.lat, p.lon, p.stopCall ?? null])));
        if (signatures.size > 1) conflictingGPS = true;
        else qualified.push(points[0]!);
      }
      const exact = qualified.filter(p => p.tripInstanceId === id).sort((a, b) => b.observedAt - a.observedAt);
      const reassigned = qualified.filter(p => p.tripInstanceId !== id).sort((a, b) => b.observedAt - a.observedAt);
      // Two distinct reassignment reports preserve uncertainty without crowding out
      // every exact-trip vehicle. Any further omitted reassignment is invalid data.
      if (reassigned.length > 2) conflictingGPS = true;
      const observations = [...reassigned.slice(0, 2), ...exact].slice(0, 10);
      return {
        v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, tripInstanceId: id, receivedAt: now,
        vehicles: conflictingGPS ? { ...aged(vehicles, now), state: 'invalid' } : aged(vehicles, now), updates: aged(updates, now),
        observations,
        ...(update ? { updatedAt: update.observedAt } : {}),
        ...(update?.cancelled ? { cancelledAt: update.observedAt } : {}),
        predictions: update?.predictions ?? [], skippedStops: update?.skippedStops ?? [],
      };
    }
    /** alarmAt is the history alarm: with collection off an alarm never runs history (gates or rides only), so
     * the stop and restore checks still prove no history alarm remains (CodeRabbit #296). wakeAt is the raw alarm. */
    private async alarms() {
      const wakeAt = await this.ctx.storage.getAlarm?.() ?? null;
      return { alarmAt: this.env.HISTORY_COLLECTION === 'enabled' ? wakeAt : null, wakeAt };
    }
    private gateWrites(units: number, now: number): boolean {
      return !this.journal || (this.env.HISTORY_COLLECTION === 'enabled'
        ? this.journal.reserveSpareWrites(units, now) : this.journal.reserveReadWrites(units, now));
    }
    /** Gate requests share BUSDV2's own rolling 40,000 a day with the BUSDV2 board sampler (busdv-archive.ts, at most
     * 30,000 of it), plus the gates' own 6,500 cap; bus GTFS-RT keeps its separate 40,000. Serialized and persisted
     * before any gate I/O. */
    private reserveGate(count: number): Promise<boolean> {
      const work = this.budgetPending.then(async () => {
        // The time is read in turn, so a caller that waited behind another never looks like a backwards clock (Neon review #296).
        const now = clock();
        const dv = structuredClone(this.saved.busDv?.budget ?? { hours: {} });
        const gate = structuredClone(this.saved.gateBudget ?? { hours: {} });
        const combined: RequestBudget = { hours: {}, lastAt: Math.max(dv.lastAt ?? 0, gate.lastAt ?? 0) };
        for (const b of [dv, gate]) for (const [hour, used] of Object.entries(b.hours)) combined.hours[hour] = (combined.hours[hour] ?? 0) + used;
        if (!reserveRequests(combined, count, now) || !reserveRequests(gate, count, now, 6500)) return false;
        if (!this.gateWrites(3, now)) throw new NjtError('sql-write-budget');
        // Memory changes before the write, so any other state-v1 save that starts meanwhile carries these requests too; a failed
        // write puts the old budget back, so it never spends requests later (Neon reviews #296, Nov26 b P3 and Nov26 c P2).
        const before = this.saved.gateBudget;
        this.saved.gateBudget = gate;
        try { await this.ctx.storage.put('state-v1', this.saved); }
        catch (error) {
          if (this.saved.gateBudget === gate) this.saved.gateBudget = before;
          throw error;
        }
        return true;
      });
      this.budgetPending = work.catch(() => {}); return work;
    }
    /** When the extra halfway bus positions answer is due, or null when there is none for the latest poll. */
    private midPositionsAt(now: number): number | null {
      const pollAt = this.saved.pollAt;
      if (!this.rawSaving || !this.rawArchive || !this.journal || this.env.HISTORY_COLLECTION !== 'enabled') return null;
      // Only at the normal 30-second pace (a cadence test already polls faster), once per poll, and never
      // close to the next poll, so a stopped poll cannot leave a one-second alarm loop.
      if (!pollAt || this.saved.midPollAt === pollAt || now >= nextPollAt(pollAt) - MID_POSITIONS_MARGIN_MS) return null;
      try { if (this.journal.intervalMs(now) !== POLL_MS) return null; } catch { return null; }
      // An alarm keeps whole milliseconds, so a half one would wake before it is due.
      return Math.floor((pollAt + nextPollAt(pollAt)) / 2);
    }
    /** Whether a stored alarm is the halfway answer's wake: before the next poll, at the normal pace, for a poll that has not had it. */
    private halfwayAlarm(alarm: number | null, now: number): boolean {
      const pollAt = this.saved.pollAt;
      if (alarm === null || !pollAt || this.saved.midPollAt === pollAt || alarm <= pollAt || alarm >= nextPollAt(pollAt)) return false;
      try { return this.journal?.intervalMs(now) === POLL_MS; } catch { return false; }
    }
    private historyNotDue(now: number): boolean {
      if (!this.journal) return false;
      try { const due = this.journal.status(now).nextAttemptAt; return due !== null && due > now; } catch { return false; }
    }
    private midPositionsDue(now: number): boolean {
      const at = this.midPositionsAt(now);
      return at !== null && at <= now && this.historyNotDue(now);
    }
    /**
     * One extra bus positions answer, saved raw and shown on the live map. It never logs in, never changes live buses, the
     * journal or the live failure status, and is tried once per poll whatever happens, so it cannot loop.
     */
    private async midPositions(): Promise<void> {
      const now = clock(), saving = this.rawArchive, token = this.saved.token, pollAt = this.saved.pollAt;
      if (!saving || !this.rawSaving) return;
      this.saved.midPollAt = pollAt;
      // A poll already running brings its own positions; extra data yields first under the archive's
      // budget pause, and the regular bus answers keep priority.
      const open = !this.pending && !this.midWork && !rawBudgetPausesRail(this.saved.rawArchive, now) && !!token && token.expiresAt > now;
      // Leaves room for the next regular poll's largest reservation (login plus both feeds), so the extra
      // answer can never push live buses over the ceiling (CodeRabbit on #327).
      const allowed = open && reserveRequests(this.saved.busBudget ??= { hours: {} }, 1, now, NJT_REQUEST_LIMIT - 3);
      if (open && !allowed) saving.recordFailure('getVehiclePositions', 'request-ceiling', now);
      // Marked as running before the first wait, so a poll that starts meanwhile never captures alongside it (Neon Nov27 b).
      const work = (async () => {
        // Persist the once-per-poll mark, the request count and any refusal before I/O.
        await this.ctx.storage.put('state-v1', this.saved);
        if (!allowed) return;
        const raw: RawResponse[] = [];
        const checks: RawCheckPoll = { answers: {}, positions: [] };
        let answer: { bytes: Uint8Array; receivedAt: number } | undefined;
        try {
          // Ends before the next regular poll is due, so a slow answer never delays it (CodeRabbit on #327).
          const timeout = Math.max(1_000, Math.min(15_000, nextPollAt(pollAt) - MID_POSITIONS_MARGIN_MS - clock()));
          const bytes = await njtRequest('getVehiclePositions', { token: token!.value }, RAW_RESPONSE_MAX_BYTES, fetchImpl, timeout), receivedAt = clock();
          answer = { bytes, receivedAt };
          if (!regionRoutes) raw.push({ feed: 'getVehiclePositions', bytes, receivedAt });
          else {
            try { raw.push(await filterRegionRaw({ feed: 'getVehiclePositions', bytes, receivedAt }, regionRoutes)); }
            catch { saving.recordFailure('getVehiclePositions', 'invalid-response', receivedAt, checks); }
          }
        } catch (error) { saving.recordFailure('getVehiclePositions', safeNjtFailure(error), clock(), checks); }
        const checkedAt = clock();
        try { await saving.capture(raw, checkedAt, [this.env.NJT_API_USERNAME, this.env.NJT_API_PASSWORD, token!.value], checks); }
        catch { this.saved.rawArchive!.reason = 'archive-error'; this.saved.rawArchive!.failures++; }
        const state = this.saved.dataChecks ??= {};
        try {
          state.pair = checkBusPair(state.pair, undefined, checks.positions, checkedAt);
        } catch { /* Collection is independent. */ }
        try {
          state.feeds = checkFeeds(state.feeds, checks.answers, new Set(['bus']), new Set(), checkedAt, 'getVehiclePositions');
        } catch { /* Collection is independent. */ }
        state.at = checkedAt;
        await this.ctx.storage.put('state-v1', this.saved);
        // Saved first, then shown: the live map gets this answer's places too.
        if (answer && this.env.BUSDV_RAW === 'enabled')
          await this.stats?.addOwnPlaces(mainFeedRows(answer.bytes, answer.receivedAt), answer.receivedAt, clock(), true).catch(() => { /* The next answer is used instead. */ });
      })();
      this.midWork = work.finally(() => { this.midWork = undefined; });
      await this.midWork;
    }
    private saveLive(feeds: BusFeeds, now: number) {
      this.saved.vehicles = keepFresh(this.saved.vehicles, feeds.vehicles, now);
      this.saved.updates = keepFresh(this.saved.updates, packPredictions(feeds.updates, now), now);
    }
    private saveTrainUpdates(now: number) {
      const current = this.trainUpdates;
      if (!current || current === this.storedTrainUpdates || this.savingTrainUpdates || !freshTrainReading(current, now)) return;
      const failed = () => { this.savingTrainUpdates = false; this.saved.rawArchive!.failures++; };
      try {
        if (!this.journal?.reserveSpareWrites(1, now)) return;
        this.savingTrainUpdates = true;
        // Not awaited, so a slow or failed copy never holds up the raw archive or the next poll's code.
        void this.ctx.storage.put(LIVE_TRAINS_KEY, current).then(() => {
          this.storedTrainUpdates = current;
          this.savingTrainUpdates = false;
        }, failed);
      } catch { failed(); }
    }
    private boardGap(at: number, until = at) {
      try { this.ghostBoard?.failed(at, until); } catch { /* Private index health never interrupts raw collection. */ }
    }
    private heldBoardPoll(manifest?: { feed: RawFeed; receivedAt: number }) {
      const busDv = this.saved.busDv, marker = busDv?.boardPendingAt;
      if (manifest?.feed === 'busdv-poll' && marker !== undefined && marker === this.saved.pollAt
        && manifest.receivedAt >= marker) return busDv;
    }
    private recoverBusDvPoll() {
      const state = this.saved.busDv, pending = state?.pending;
      if (!state) return;
      // A reserved poll is spent even if the Worker stopped before collecting it. The next state save persists
      // the gap and removes the marker together, leaving the reserved requests and cursor alone.
      const at = state.boardPendingAt ?? (typeof pending === 'number' ? state.lastPollAt ?? this.saved.pollAt : pending?.board ? pending.at : undefined);
      if (at !== undefined && Number.isFinite(at) && at > 0) this.boardGap(at);
      delete state.pending;
      delete state.boardPendingAt;
    }
    private async refresh(markLiveReady: () => void, now: number): Promise<BusFeeds> {
      this.recoverBusDvPoll();
      this.saved.pollAt = now;
      // Only a switched-on archive saves or counts new responses; a draining one just finishes old work.
      const saving = this.rawSaving ? this.rawArchive : undefined;
      const checks: RawCheckPoll = { answers: {}, positions: [] };
      const recordFailure = (feed: RawFeed, code: string, at: number, stream?: string, emptyBody?: true) =>
        saving?.recordFailure(feed, code, at, checks, stream, emptyBody);
      // Decide the budget pause once: the hourly retry below restarts the pause clock, and a second
      // check after it would skip every feed decided later in this poll.
      const rawOpen = !!saving && !rawBudgetPausesRail(this.saved.rawArchive, now);
      const railDue = rawOpen && this.env.RAIL_GTFSRT_RAW === 'enabled';
      // D84: RailData (train positions, every station's board, messages, schedules) is a separate switch.
      const railDataDue = rawOpen && this.env.RAILDATA_RAW === 'enabled';
      const railData = railDataDue ? new RailDataArchive(this.saved.railData ??= newRailDataState(), this.rail, clock) : undefined;
      const railDataPlan = railData?.prepare(now);
      if (railDataPlan === 'request-ceiling') recordFailure('raildata-poll', 'request-ceiling', now);
      // D84: BUSDV2 (every bus stop's departure board, bus and light rail vehicle locations) is its own
      // NJ Transit API with its own 40,000 a day; it shares only the raw archive's guards.
      const busDvDue = rawOpen && this.env.BUSDV_RAW === 'enabled';
      let statsAnswer: { rows: unknown[]; at: number; ownTimes?: boolean } | undefined;
      /** The main GPS answer, for a poll whose list of every bus never came. */
      let mainAnswer: { bytes: Uint8Array; receivedAt: number } | undefined;
      const busDvState = busDvDue ? this.saved.busDv ??= newBusDvState() : undefined;
      const busDv = busDvState && new BusDvArchive(busDvState, this.env, fetchImpl, clock, undefined, !!this.ghostBoard,
        (rows, at) => {
          statsAnswer = { rows, at };
          if (this.env.SECOND_FEED_GPS === 'on') try { this.saved.secondFeed = takeSecond(rows, at, this.saved.secondFeed); } catch { delete this.saved.secondFeed; }
        });
      if (busDvState) {
        // Position polls and the extra PABT board can continue while the rotation is stalled.
        const sweepStart = busDvState.boardSweepAt ?? busDvState.boardRotationAt ?? busDvState.lastPollAt;
        if (sweepStart !== undefined && now - sweepStart > BOARD_GAP_MS) this.boardGap(sweepStart, now);
        if (!busDvState.locations?.length) this.boardGap(busDvState.lastPollAt ?? now, now);
      }
      const busDvPlan = busDv?.prepare(now);
      if (!busDvDue || busDvPlan === 'request-ceiling'
        || (typeof busDvPlan === 'object' && (busDvPlan.refusal || busDvPlan.boardBudgetPaused))) this.boardGap(now);
      if (busDvPlan === 'request-ceiling') recordFailure('busdv-poll', 'request-ceiling', now);
      // Port Authority crossings and 511NJ incidents: once a minute, under the same raw guards.
      const trafficDue = rawOpen && this.env.TRAFFIC_RAW === 'enabled';
      const traffic = trafficDue ? new TrafficArchive(this.saved.traffic ??= {}, fetchImpl, clock) : undefined;
      const trafficSlot = traffic?.prepare(now);
      const weatherDue = rawOpen && this.env.WEATHER_RAW === 'enabled';
      if (railDue || railDataDue || busDvDue || trafficDue || weatherDue) startRailBudgetRetry(this.saved.rawArchive, now);
      const weather = weatherDue ? new WeatherArchive(this.saved.weather ??= {}, fetchImpl, clock) : undefined;
      const weatherPlan = weather?.prepare(now);
      const rail = railDue ? new RailGtfsrt(this.saved.railGtfsrt ??= newRailGtfsrtState(), this.env, async () => {
        if (!this.journal?.reserveRawWrites(3, clock())) throw new NjtError('sql-write-budget');
        await this.ctx.storage.put('state-v1', this.saved);
      }, fetchImpl, clock) : undefined;
      const railPlan = rail?.prepare(now);
      const railReason = this.saved.railGtfsrt?.reason;
      if (rail && !railPlan && railReason && ['request-ceiling', 'token-limit', 'configuration-missing'].includes(railReason)) {
        for (const feed of ['rail-getVehiclePositions', 'rail-getTripUpdates', 'rail-getAlerts'] as const) recordFailure(feed, railReason, now);
      }
      const needsAuth = !this.saved.token || this.saved.token.expiresAt <= now;
      // Bus alerts are saved whole, raw only, while statewide saving is on (no region file).
      const busAlerts = !!saving && !regionRoutes;
      const authMints = this.saved.authMints = recentLogins(this.saved.authMints, now);
      const authFailures = this.saved.authFailures ?? 0;
      const refusedToken = !this.saved.token && (this.saved.failures?.vehicles?.code === 'access-denied' || this.saved.failures?.updates?.code === 'access-denied');
      const authCooldown = needsAuth && loginBlocked(now, this.saved.authAt, authFailures, refusedToken, authMints);
      // Live buses reserve first; alerts take one more request only if it still fits (Neon Nov26 e, #301 P2).
      const busBudget = this.saved.busBudget ??= { hours: {} };
      const busAllowed = !authCooldown && reserveRequests(busBudget, needsAuth ? 3 : 2, now);
      const alertsAllowed = busAllowed && busAlerts && reserveRequests(busBudget, 1, now);
      this.ghostBoard?.checkIn(clock());
      // Persist the pace limit before I/O, so an eviction cannot multiply upstream requests.
      await this.ctx.storage.put('state-v1', this.saved);
      this.saved.failures = { ...this.saved.failures };
      const raw: RawResponse[] = [], rawSecrets = [this.env.NJT_API_USERNAME, this.env.NJT_API_PASSWORD];
      let polled: BusFeeds;
      let ghostFixesOmitted: true | undefined = this.ghostBoard ? undefined : true;
      try {
        if (authCooldown) throw new NjtError('authentication-cooldown');
        if (!busAllowed) throw new NjtError('request-ceiling');
        if (!this.saved.token || this.saved.token.expiresAt <= now) {
          // Count an attempt before I/O so an interrupted login still has a durable retry delay.
          this.saved.authAt = now; this.saved.authFailures = authFailures + 1; authMints.push(now);
          await this.ctx.storage.put('state-v1', this.saved);
          this.saved.token = { value: await authenticate(this.env, fetchImpl), expiresAt: now + 20 * 3600_000 };
          this.saved.authFailures = 0;
          delete this.saved.failures.authentication;
          await this.ctx.storage.put('state-v1', this.saved);
        }
        const token = this.saved.token.value;
        // One endpoint refusing the token must not cut off the other: keep the shared token while a
        // feed still works with it. A refusal with no working feed drops it and paces re-login.
        let denials = 0, successes = 0;
        rawSecrets.push(token);
        const fetchFeed = async (endpoint: 'getVehiclePositions' | 'getTripUpdates', kind: 'vehicles' | 'updates') => {
          // A cooldown is not a new endpoint attempt: retain the last failure until that feed retries.
          delete this.saved.failures![kind];
          if (endpoint === 'getVehiclePositions') this.upstreamVehicleAttempts++;
          try {
            const bytes = await njtRequest(endpoint, { token }, saving ? RAW_RESPONSE_MAX_BYTES : 8 * 1024 * 1024, fetchImpl), receivedAt = clock();
            if (endpoint === 'getVehiclePositions') mainAnswer = { bytes, receivedAt };
            // D84: with no region file every statewide bus response is saved whole, as before D83.
            if (saving && !regionRoutes) raw.push({ feed: endpoint, bytes, receivedAt });
            if (saving && regionRoutes) {
              // Filtering/decoding failure must never replace live data or interrupt corridor history.
              try { raw.push(await filterRegionRaw({ feed: endpoint, bytes, receivedAt }, regionRoutes)); }
              catch { recordFailure(endpoint, 'invalid-response', receivedAt); }
            }
            const feed = normalize(bytes, kind, receivedAt, !!this.ghostBoard, () => { ghostFixesOmitted = true; });
            if (feed.feed.state !== 'invalid') successes++;
            return { ...feed, fetchedAt: receivedAt };
          }
          catch (error) {
            recordFailure(endpoint, safeNjtFailure(error), clock());
            this.saved.failures![kind] = { code: safeNjtFailure(error), at: now };
            if (error instanceof NjtError && error.code === 'access-denied') denials++;
            return unavailable();
          }
        };
        // Raw only: an alerts failure is recorded for saving and never touches live buses or the shared token.
        const saveAlerts = async () => {
          try {
            // Its own shorter limit, so a slow alerts answer never holds a poll for the bus feeds' 15 seconds.
            const bytes = await njtRequest('getAlerts', { token }, RAW_RESPONSE_MAX_BYTES, fetchImpl, ALERTS_TIMEOUT_MS), receivedAt = clock();
            raw.push({ feed: 'getAlerts', bytes, receivedAt });
          } catch (error) { recordFailure('getAlerts', safeNjtFailure(error), clock()); }
        };
        if (busAlerts && !alertsAllowed) recordFailure('getAlerts', 'request-ceiling', now);
        const alerts = alertsAllowed ? saveAlerts() : undefined;
        const [vehicles, updates] = await Promise.all([fetchFeed('getVehiclePositions', 'vehicles'), fetchFeed('getTripUpdates', 'updates')]);
        if (denials > 0 && successes === 0) this.saved.token = undefined;
        // Live buses are set before the alerts answer is awaited, so alerts never delay them.
        polled = { vehicles, updates, ghostFixesOmitted };
        this.saveLive(polled, clock());
        markLiveReady();
        await alerts;
      } catch (error) {
        for (const feed of busAlerts ? ['getVehiclePositions', 'getTripUpdates', 'getAlerts'] as const : ['getVehiclePositions', 'getTripUpdates'] as const) recordFailure(feed, safeNjtFailure(error), now);
        // Preserve the original failure throughout authentication cooldown instead of hiding it.
        if (!(error instanceof NjtError && error.code === 'authentication-cooldown' && this.saved.failures.authentication))
          this.saved.failures.authentication = { code: safeNjtFailure(error), at: now };
        polled = { vehicles: unavailable(), updates: unavailable() };
        this.saveLive(polled, clock());
        markLiveReady();
      }
      // Starts only after live buses are set: a Worker has 6 connections at a time, so archive calls
      // started earlier could queue the live bus fetches behind them. Runs beside the rail GTFS-RT fetch.
      const railDataWork = railData && typeof railDataPlan === 'object' ? railData.collect(railDataPlan).catch(() => undefined) : undefined;
      const busDvWork = busDv && typeof busDvPlan === 'object' ? busDv.collect(busDvPlan).then(result => {
        if (busDvPlan.requests.some(request => request.method === 'getBusDV')
          && !result.responses.some(response => response.feed === 'busdv-poll')) this.boardGap(now);
        return result;
      }, () => { this.boardGap(now); return undefined; }) : undefined;
      if (rail && railPlan) {
        try {
          const result = await rail.collect(railPlan);
          raw.push(...result.responses); rawSecrets.push(...result.secrets);
          for (const { feed, code, at } of result.failures) recordFailure(feed, code, at);
          const answer = result.responses.find(response => response.feed === 'rail-getVehiclePositions');
          if (answer) {
            const trains = readTrainPositions(answer.bytes, answer.receivedAt);
            if (trains) this.stats?.setTrains({ sourceAt: answer.receivedAt, ...trains });
          }
          const updates = result.responses.find(response => response.feed === 'rail-getTripUpdates');
          if (updates) {
            const next = readTrainUpdates(updates.bytes, updates.receivedAt), prior = this.trainUpdates;
            if (!next) this.saved.rawArchive!.failures++;
            else if (!prior || next.feedAt > prior.feedAt || (next.feedAt === prior.feedAt
              && (next.omitted !== prior.omitted || JSON.stringify(next.trains) !== JSON.stringify(prior.trains)))) {
              this.trainUpdates = next;
            }
          }
        } catch { this.saved.rawArchive!.failures++; }
      }
      // After the rail feeds, so with RailData and BUSDV2 at most five connections are open at once.
      // Weather waits for the crossings, so the two together still hold one connection, and both count
      // their time budget from this one start, so the pair ends as RailData and BUSDV2 do (Neon on #307).
      // The crossings stop starting calls 8 seconds in, so weather always gets its turn (Neon Nov26 g, #314).
      const laneStart = clock();
      const observeFailure = (stream: string, code: string, at: number, sourceName: string) => {
        noteRawCheckFailure(checks, stream, code, at);
        this.latest.fail(sourceName, code, at);
      };
      const observeReading = (sourceName: string, at: number, text: string) => {
        this.latest.accept(sourceName, at, text);
        if (sourceName === 'crossingTimes') this.crossingHistory?.observe(at, parseLatestReading(sourceName, text) ?? []);
        if (sourceName === ALERTS_SOURCE) this.weatherDays?.observe(at, text);
      };
      const priorPath = this.latest.pathReading;
      const trafficWork = traffic && trafficSlot !== undefined ? traffic.collect(trafficSlot, laneStart, observeFailure, observeReading).catch(() => undefined) : undefined;
      const weatherWork = weather && weatherPlan ? (trafficWork ?? Promise.resolve()).then(() => weather.collect(weatherPlan, laneStart, observeFailure, observeReading)).catch(() => undefined) : undefined;
      for (const work of [railDataWork, busDvWork, trafficWork, weatherWork]) {
        if (!work) continue;
        const result = await work;
        if (!result) this.saved.rawArchive!.failures++;
        else {
          raw.push(...result.responses); rawSecrets.push(...result.secrets);
          for (const failure of result.failures) {
            const { feed, code, at } = failure, mode = 'mode' in failure ? failure.mode : undefined;
            let stream: string | undefined;
            if (feed === 'busdv-getVehicleLocations' && mode) stream = `busdv-poll/getVehicleLocations:${mode}`;
            if (feed === 'busdv-getLocations' && mode) stream = `busdv-getLocations:${mode}`;
            if (feed === 'busdv-getBusRoutes' && mode) stream = `busdv-getBusRoutes:${mode}`;
            // Not a gap in the missing-bus count by itself: how long a terminal went unread decides that (sampleTerminals, below).
            if (feed === 'busdv-getBusDV') stream = 'busdv-poll/getBusDV';
            if (feed === 'busdv-getTripStops') stream = 'busdv-poll/getTripStops';
            if (feed === 'raildata-getVehicleData' || feed === 'raildata-getTrainSchedule' || feed === 'raildata-getStationMSG')
              stream = `raildata-poll/${feed.slice('raildata-'.length)}`;
            recordFailure(feed, code, at, stream, 'emptyBody' in failure && failure.emptyBody === true ? true : undefined);
          }
        }
      }
      // Written only when a new board arrived; a failed write keeps the board in memory and is counted.
      // Live gates read the board just fetched, so they need no NJ Transit request of their own (gates showed
      // "request-ceiling" on Dec 3, 2026, while this board held them).
      if (busDv?.pabtDvRows) this.gates.ingestBoard(busDv.pabtDvRows.rows, busDv.pabtDvRows.at);
      if (busDv?.pabtBoard) {
        this.pabt = { ...busDv.pabtBoard, dvRows: busDv.pabtDvRows };
        // The matching rows can contain longer upstream strings than the display rows. Save the display board
        // even if the combined value is unusually large. Live gate matching already received the full rows.
        const value = this.pabt.dvRows && 2 * JSON.stringify(this.pabt).length > 1_700_000 ? busDv.pabtBoard : this.pabt;
        if (value !== this.pabt) this.noteLimit('pabt-gates')('storage-limit', clock());
        try { await this.ctx.storage.put(PABT_KEY, value); } catch { this.saved.rawArchive!.failures++; }
      }
      if (this.rawArchive) {
        // One capture at a time: live buses above never wait, only this archive step does, so a receipt
        // the halfway answer is still uploading is never recovered twice (Codex and CodeRabbit on #327).
        if (this.midWork) await this.midWork.catch(() => undefined);
        const checkedAt = clock();
        // Raw writes cannot interrupt live buses or normalized corridor evidence.
        try { await this.rawArchive.capture(raw, checkedAt, rawSecrets, saving ? checks : undefined); }
        catch {
          this.saved.rawArchive!.reason = 'archive-error'; this.saved.rawArchive!.failures++;
          if (this.saved.busDv?.boardPendingAt === now) this.boardGap(now);
        }
        if (saving) try {
          const coverage = busDvCoverageStatus(this.saved.busDv);
          const newCoverage = coverage && Object.fromEntries(Object.entries(coverage).filter(([, value]) => value.at >= now));
          const riverAsked = typeof busDvPlan === 'object' && busDvPlan.requests.some(request =>
            request.method === 'getVehicleLocations' && request.mode === 'RL');
          this.updateDataChecks(now, checkedAt, checks, newCoverage, riverAsked);
        } catch { /* Collection is independent. */ }
      }
      // The Data page's readings: each feed's last raw answer, overwritten in the same flush as this run's state save
      // below, only when it changed (or every 10 minutes for a repeated answer). Written after the raw archive step and
      // not awaited, so it never holds up raw history; a failed write stays pending for the next run.
      const unsaved = this.latest.unsaved();
      if (unsaved) {
        // Each feed is marked stored when its own write lands, so one failing feed never makes the others write again (Neon on #530).
        for (const [key, value] of Object.entries(unsaved.entries)) {
          try {
            void this.ctx.storage.put(key, value)
              .then(() => this.latest.stored(unsaved.version, { [key]: value }), () => { /* The page copy is a convenience. */ });
          } catch { /* Same: a synchronous failure only leaves that feed pending. */ }
        }
      }
      if (this.ghostBoard && ghostTerminals && busDvState && busDv) {
        this.ghostBoard.sampleTerminals(ghostTerminals, busDvState.locations ?? [], busDv.boardSamples,
          clock(), BOARD_GAP_MS);
      }
      // Other checkpoints can run during the board request and raw capture. Clear the marker only
      // when this save also carries the raw capture and coverage outcome.
      if (this.saved.busDv?.boardPendingAt === now) delete this.saved.busDv.boardPendingAt;
      await this.ctx.storage.put('state-v1', this.saved);
      if (mainAnswer && this.stats && this.env.BUSDV_RAW === 'enabled') {
        const rows = mainFeedRows(mainAnswer.bytes, mainAnswer.receivedAt);
        await this.stats.addOwnPlaces(rows, mainAnswer.receivedAt, clock(), false).catch(() => { /* The map keeps the places it has. */ });
        // An answer that names no bus at all counts as no answer while the main feed names some: NJ Transit always has buses out.
        if (rows && !statsAnswer?.rows.some(isVehicleLocationRow)) statsAnswer = { rows, at: mainAnswer.receivedAt, ownTimes: true };
      }
      if (statsAnswer) await this.stats?.addVehicleRows(statsAnswer.rows, statsAnswer.at, clock(), statsAnswer.ownTimes)
        .catch(() => { /* Derived stats cannot interrupt raw collection. */ });
      await this.stats?.saveTrains(clock()).catch(() => { /* The next train answer is saved instead. */ });
      this.saveTrainUpdates(clock());
      // A repeated raw answer may not need a Data page write. Only this minute's new PATH reading
      // can use a spare write in that case, after the archive and the train checkpoint.
      if (this.latest.pathReading !== priorPath && !unsaved?.entries[PATH_CHECKPOINT_KEY]) {
        try {
          const checkpoint = this.latest.pathCheckpoint();
          if (checkpoint && this.journal?.reserveSpareWrites(1, clock())) {
            void this.ctx.storage.put(PATH_CHECKPOINT_KEY, checkpoint).catch(() => { /* PATH still answers from memory. */ });
          }
        } catch { /* PATH still answers from memory. */ }
      }
      return polled;
    }
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname + url.search === WAKE_PATH) {
        // Cloudflare drops an alarm after its last failed retry (about two minutes), so a longer storage outage would
        // end saving until someone opens the app. This only sets the usual alarm again; it never polls by itself.
        await this.ready;
        if (clock() - this.saved.pollAt > WAKE_AFTER_MS && await this.ctx.storage.getAlarm?.() === null) await this.arm();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === LATEST_PATH) {
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
        if (hasQuery(url)) return new Response('Invalid latest query', { status: 400 });
        // The saved copy is read back while starting; memory alone still answers if that start failed.
        await this.ready.catch(() => undefined);
        return new Response(this.latest.body(clock()), {
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=30' },
        });
      }
      if (isForecastPath(url.pathname)) {
        if (request.method !== 'GET') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET' } });
        await this.ready.catch(() => undefined);
        try {
          const body = this.crossingHistory?.forecast(clock());
          if (body) return Response.json(url.pathname === FORECAST_PATH ? body : halfHourly(body));
        } catch { /* Unavailable below. */ }
        return new Response('Crossing forecast unavailable', { status: 503 });
      }
      if (url.pathname === OWNER_OVERFLOW_PROBE_PATH) {
        const denied = await overflowProbeDenied(request, this.env);
        if (denied) return denied;
        await this.ready;
        const { journal, rawArchive } = this;
        if (!this.rawSaving || !rawArchive || !journal) return ownerRoutesError('archive-unavailable', 503);
        const result = await rawArchive.armOverflowProbe(() => journal.reserveRawWrites(1, clock()));
        if (result === 'unavailable') return ownerRoutesError('archive-budget', 503);
        return new Response(null, { status: result === 'armed' ? 202 : 409, headers: privateOwnerHeaders });
      }
      if (isFleetOrRailTimesPath(url.pathname)) {
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
        if (hasQuery(url)) return new Response(null, { status: 400 });
        await this.ready;
        if (isRailTimesPath(url.pathname)) {
          const now = clock(), trains = this.trainUpdates, path = this.latest.pathReading;
          const body = url.pathname === LIVE_PATH
            ? path && freshPathReading(path, now) ? path : unavailablePath(path)
            : trains && freshTrainReading(trains, now) ? trains : unavailableTrains(trains);
          return Response.json(body, { headers: { 'cache-control': body.state === 'live' ? LIVE_TRAINS_CACHE : 'no-store' } });
        }
        // Read-only: the same wake as a Stats read, never an NJ Transit request or a demand refresh.
        // /v2/fleet keeps its two-minute trains: an app copy from before D118 rejects a whole answer holding an older one.
        const fleet = url.pathname === FLEET_PATH ? await this.stats?.fleet(clock())
          : await this.stats?.fleet2(clock(), url.pathname === FLEET2_PATH ? undefined : fleetMaxAgeMs('train'), url.pathname === FLEET_START_PATH);
        if (fleet === undefined) return new Response(null, { status: 404 });
        if (fleet === null) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' } });
        return Response.json(fleet, { headers: { 'cache-control': FLEET_CACHE } });
      }
      if (url.pathname === STATS_PATH) {
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
        if (url.search) return new Response(null, { status: 400 });
        await this.ready;
        const accept = request.headers.get('accept');
        const body = this.stats ? await this.stats.body(clock(), accept === STATS_TERMINAL_ACCEPT ? 'terminal' : accept === STATS_ESTIMATES_ACCEPT ? 'estimates' : accept === STATS_TRAINS_ACCEPT ? 'trains' : 'bus') : JSON.stringify(STATS_OFF);
        // The saved counter could not be read: say "try again", never "not turned on", so the page keeps its last numbers.
        if (body === null) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' } });
        return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', vary: 'Accept' } });
      }
      if (url.pathname === TROUBLE_PATH) {
        if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } });
        if (this.env.TRANSIT_TROUBLE !== 'on') return troubleNotReady();
        if (url.search) return new Response(null, { status: 400 });
        return readTrouble(this.ctx.storage.sql ? this.ctx.storage as HistoryStorage : undefined);
      }
      if (url.pathname === OWNER_ROUTES_PATH) {
        const denied = await ownerAuthorization(request, this.env.OWNER_HISTORY_SECRET);
        if (denied) return denied.status === 404 ? ownerRoutesError('unauthorized', 401) : denied;
        if (request.method !== 'GET') return ownerRoutesError('method', 405);
        const query = ownerRoutesQuery(url);
        if (!query) return ownerRoutesError('invalid-query', 400);
        await this.ready;
        const { journal } = this, bucket = this.env.HISTORY_ARCHIVE;
        if (!journal || !bucket) return ownerRoutesError('rollup-unavailable', 503);
        const now = clock();
        try {
          const storage = this.ctx.storage as HistoryStorage;
          const checkpoint = readGhostRuns(storage);
          const reads = 2 * query.days;
          if (!new OwnerHistory(storage).reserve(0, reads, now,
            (units, at) => journal.reserveReadWrites(units, at, 2500))) return ownerRoutesError('archive-budget', 503);
          return await readOwnerRoutes(bucket, ds, query, now, this.ghostBoard, checkpoint, readGhostSkippedDays(storage));
        } catch { return ownerRoutesError('rollup-unavailable', 503); }
      }
      if (url.pathname === OWNER_HISTORY_PATH) {
        const denied = await ownerAuthorization(request, this.env.OWNER_HISTORY_SECRET);
        if (denied) return denied;
        const headers = { 'cache-control': 'private, no-store', 'vary': 'Authorization' };
        if (request.method !== 'GET') return Response.json({ error: 'Method not allowed' }, { status: 405, headers });
        const query = ownerQuery(new URL(request.url));
        if (!query) return Response.json({ error: 'Invalid query' }, { status: 400, headers });
        await this.ready;
        if (!this.journal || !this.ctx.storage.sql || !this.ctx.storage.transactionSync) return Response.json({ error: 'history-unavailable' }, { status: 503, headers });
        const bucket = this.env.HISTORY_ARCHIVE as unknown as Partial<ArchiveReader> | undefined;
        return new OwnerHistory(this.ctx.storage as HistoryStorage, typeof bucket?.list === 'function' && typeof bucket.get === 'function' ? bucket as ArchiveReader : undefined)
          .read(query, clock(), (units, at) => this.journal!.reserveReadWrites(units, at, 2500));
      }
      await this.ready;
      // Ride alert routes never trigger a demand refresh; the alarm polls for active rides.
      if (url.pathname === '/v1/ride-alerts' || url.pathname.startsWith('/v1/ride-alerts/')) {
        if (this.rides) return this.rides.handle(request, this.env);
        return Response.json({ v: 1, available: false }, { status: url.pathname === '/v1/ride-alerts/config' ? 200 : 503, headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/gates') {
        const headers = { 'cache-control': 'no-store' };
        if (request.method !== 'GET') return Response.json({ error: 'invalid-method' }, { status: 405, headers });
        if (url.search) return Response.json({ error: 'invalid-query' }, { status: 400, headers });
        return Response.json(this.gates.answer(), { headers });
      }
      // Health reads never create evidence or trigger a demand refresh.
      if (url.pathname === '/v1/collection') {
        let collection: unknown;
        try { collection = this.journal ? { ...this.journal.status(clock()), error: this.collectionError,
          ...await this.alarms(), rawArchive: this.rawStatus(), busDvCoverage: busDvCoverageStatus(this.saved.busDv), dataChecks: this.wrongDataStatus(), archive: this.archive?.status(clock()) ?? { configured: !!this.env.HISTORY_ARCHIVE, enabled: false } } : { enabled: false, reason: this.collectionError ? 'storage-unavailable' : 'disabled', dataChecks: this.wrongDataStatus() }; }
        catch { collection = { enabled: this.env.HISTORY_COLLECTION === 'enabled', reason: 'storage-unavailable', error: true, dataChecks: this.wrongDataStatus() }; }
        return Response.json({ v: 1, collection, limits: await this.limits(clock()), gates: this.gates.health(), rideAlerts: this.rideHealth(), arrivalConfidence: this.confidenceHealth(),
          ...(this.env.TRANSIT_TROUBLE === 'on' ? { transitTrouble: this.trouble?.health(clock()) ?? {
            operation: 'transit-trouble', methodVersion: METHOD_VERSION, reason: this.env.HISTORY_COLLECTION === 'enabled' ? 'storage-unavailable' : 'paused',
          }, trainLateness: this.trainLateness?.health(clock()) ?? trainLatenessHealth(this.env.HISTORY_COLLECTION === 'enabled'
            ? 'storage-unavailable' : 'paused'), estimateScore: this.estimateScore?.health(clock()) ?? estimateScoreHealth(
            this.env.HISTORY_COLLECTION === 'enabled' ? 'storage-unavailable' : 'paused') } : {}) }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/earlier-buses') {
        if (this.env.EARLIER_BUSES !== 'public') return new Response('Not found', { status: 404 });
        const query = parseEarlierQuery(url.searchParams, ds);
        if (!query) return Response.json({ v: 1, error: 'invalid' }, { status: 400 });
        try {
          const answer = this.earlier?.answer(query, clock());
          if (answer) return Response.json(answer, { headers: { 'cache-control': 'no-store' } });
        } catch { /* unknown stays unknown */ }
        return Response.json({ v: 1, state: 'unavailable' }, { status: 503 });
      }
      // Aggregates only, from SQLite. Never a demand refresh or an NJ Transit request.
      if (url.pathname === '/v1/arrival-confidence') {
        const key = parseConfidenceQuery(url.searchParams, ds);
        if (!key) return Response.json({ v: 1, error: 'invalid' }, { status: 400, headers: { 'cache-control': 'no-store' } });
        const { pool, date, ...asked } = key, now = clock(), stormDate = this.weatherDays?.storm(now);
        // Without its weather rows, a date that nobody checked is not known, so it does not count.
        const weather = (day: string) => this.weatherDays?.on(day, now) ?? checkedWeather(day) ?? 'unknown';
        try { if (this.confidence) return Response.json(this.confidence.answer(asked, pool, { weather, ...(date ? { date } : {}), ...(stormDate ? { stormDate } : {}) }), { headers: { 'cache-control': 'public, max-age=600' } }); }
        catch { /* unreadable aggregate: unavailable, never a guess */ }
        return Response.json({ v: 1, state: 'unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
      }
      // Saved board only: never a demand refresh or an extra NJ Transit request.
      if (url.pathname === '/v1/pabt-gates') {
        const route = url.searchParams.get('route')?.toUpperCase(), board = this.pabt, now = clock();
        const rows = board ? board.rows.filter(r => !route || r.route.toUpperCase() === route) : [];
        return Response.json({ v: 1, source: 'NJ Transit DepartureVision (BUSDV2), Port Authority board', stop: 'PABT',
          savedAt: board?.at ?? null, ageSeconds: board ? Math.max(0, Math.round((now - board.at) / 1000)) : null,
          boardRows: board?.total ?? null, truncated: board?.truncated ?? false,
          note: 'Gates as NJ Transit posted them when Dale last saved the board; they can change. Blank gate means not posted yet.',
          noteEs: 'Puertas tal como NJ Transit las publicó cuando Dale guardó el tablero por última vez; pueden cambiar. Una puerta en blanco significa que aún no se ha publicado.', rows },
        { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/rail') {
        return Response.json(await this.rail.board(url.searchParams.get('station')!), { headers: { 'cache-control': 'no-store' } });
      }
      // Saved positions only: never a demand refresh or an extra NJ Transit request. One per reporting bus, no vehicle numbers.
      if (url.pathname === BUSES_PATH) {
        const now = clock(), vehicles = this.riderVehicles(now);
        return Response.json({ v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: now,
          vehicles: aged(vehicles, now), buses: summarizeCorridorBuses(vehicles.observations, describeTrip, now),
        }, { headers: { 'cache-control': 'no-store' } });
      }
      const started = this.poll();
      const armAfterPoll = async () => {
        // A paced read cannot change the schedule. Alarm dispatch invalidates this hint before any await.
        if (started || this.alarmArmedAt === undefined || this.alarmArmedAt <= clock()) {
          try { await this.arm(); } catch { this.alarmArmedAt = undefined; this.collectionError = true; }
        }
      };
      if (this.pending) {
        // Keep the original alarm timing and let a demand-started pass finish after the response.
        const finishing = this.pending.then(armAfterPoll, () => { this.collectionError = true; return armAfterPoll(); });
        if (started) this.ctx.waitUntil?.(finishing);
        await this.riderWait();
      } else await armAfterPoll();
      const trip = url.searchParams.get('trip')!, date = url.searchParams.get('date')!, vehicle = url.searchParams.get('vehicle');
      const now = clock(), vehicles = liveFeed(this.saved.vehicles, now), updates = liveFeed(this.saved.updates, now);
      const age = (feed: NormalizedFeed) => aged(feed, now);
      if (url.pathname === '/v1/departures') {
        const queries = readWorkerDepartures(ds, url.searchParams.get('q'));
        return Response.json({ v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: now,
          vehicles: age(vehicles), updates: age(updates), items: summarizeDepartures(ds, queries, this.riderVehicles(now), updates, now),
        }, { headers: { 'cache-control': 'no-store' } });
      }
      if (url.pathname === '/v1/status') {
        let collection: unknown = { enabled: false, reason: 'disabled' };
        try {
          if (this.journal) collection = { ...this.journal.status(now), error: this.collectionError,
            ...await this.alarms(), rawArchive: this.rawStatus(), busDvCoverage: busDvCoverageStatus(this.saved.busDv), dataChecks: this.wrongDataStatus(), archive: this.archive?.status(now) ?? { configured: !!this.env.HISTORY_ARCHIVE, enabled: false } };
          else if (this.collectionError) collection = { enabled: false, reason: 'storage-unavailable', error: true };
        } catch { collection = { enabled: this.env.HISTORY_COLLECTION === 'enabled', reason: 'storage-unavailable', error: true }; }
        let rail: unknown = { error: true };
        try { rail = await this.rail.health(); } catch { /* Health never fails on rail storage. */ }
        return Response.json({ v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, bootedAt: new Date(this.bootedAt).toISOString(), collection, rideAlerts: this.rideHealth(), rail,
        connectionFailures: this.saved.failures ?? {},
        vehicles: age(vehicles), updates: age(updates), vehicleDiagnostics: vehicles.diagnostics, updateDiagnostics: updates.diagnostics, reportingBuses: new Set(vehicles.observations.filter((o) => now - o.observedAt <= 120_000).map((o) => o.vehicleId)).size,
        // The newest fresh bus's trip and service date only (schedule data, no vehicle or position), for the deploy's
        // tracker check through the public /v1/live endpoint (Codex, #322).
        exampleTrip: vehicles.observations.filter((o) => now - o.observedAt <= 120_000).sort((a, b) => b.observedAt - a.observedAt)[0]?.tripInstanceId ?? null,
      }, { headers: { 'cache-control': 'no-store' } });
      }
      return Response.json(this.snapshot(trip, date, vehicle, now), { headers: { 'cache-control': 'no-store' } });
    }
    /** Aggregate counts and limits only: never trips, vehicles, stops, samples or archive keys. */
    private confidenceHealth() {
      try { return this.confidence ? { ...this.confidence.status(), ...this.weatherDays?.health(clock()), backfill: this.backfill?.status() ?? { configured: false } } : { available: false }; }
      catch { return { available: false, error: true }; }
    }
    /** Health shows only how many rides are active: never ids, push addresses, trips or stops. */
    private rideHealth() {
      try { return { active: this.rides?.activeCount() ?? 0 }; } catch { return { active: 0 }; }
    }
  };
}

/** The one method each ride alert route takes (docs/LOCKED_STOP_ALERTS.md, ride alerts API); undefined is not a route. */
function rideMethod(path: string): 'GET' | 'POST' | 'DELETE' | undefined {
  if (path === '/v1/ride-alerts/config') return 'GET';
  if (path === '/v1/ride-alerts') return 'POST';
  const match = RIDE_PATH.exec(path);
  if (!match) return;
  return !match[2] ? 'DELETE' : match[2] === 'latest' ? 'GET' : 'POST';
}

export function createRouter(ds: Dataset, rawGeometry?: unknown, rawRescue?: unknown) {
  // Static delivery only: geometry is never passed to the recorder or upstream poller.
  let geometry: string | undefined;
  if (rawGeometry != null) {
    try {
      const text = JSON.stringify(rawGeometry);
      if (new TextEncoder().encode(text).byteLength <= MAX_GEOMETRY_BYTES) { parseRouteGeometry(rawGeometry, ds); geometry = text; } // serve the checked file as built (compact), not the in-memory expansion
    } catch { /* Optional malformed geometry disables distance, never the recorder/router. */ }
  }
  // The wider rescue schedule (#32) is static delivery too: it never reaches the recorder, the
  // upstream poller or the trip checks below, which use the corridor schedule only.
  let rescue: string | undefined;
  if (rawRescue != null) {
    try {
      const text = JSON.stringify(rawRescue);
      if (new TextEncoder().encode(text).byteLength <= RESCUE_SCHEDULE_MAX_BYTES) { parseRescueSchedule(rawRescue, ds); rescue = text; }
    } catch { /* A malformed or mismatched wider schedule is not served; the corridor schedule is unaffected. */ }
  }
  const roadTimes = createRoadTimesHandler(), earthTile = createEarthTiles();
  const schedule = JSON.stringify(ds), { trips } = departureIndex(ds);
  let scheduleVersion: Promise<string> | undefined;
  /** The same schedule in about a ninth of the bytes, worked out once for each start of the Worker. */
  let smallSchedule: string | undefined;
  return {
    /** The Cron Trigger in wrangler.jsonc: a backup for the feed object's own alarm (docs/HISTORY_COLLECTION.md). */
    async scheduled(_controller: unknown, env: Pick<Env, 'FEED'>): Promise<void> {
      try { await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(new Request('https://internal' + WAKE_PATH)); }
      catch { /* The next run, five minutes later, tries again. */ }
    },
    async fetch(request: Request, env: Env): Promise<Response> {
      const origin = request.headers.get('origin'), url = new URL(request.url);
      // Dale's own address shows its pages and nothing of this server (D147).
      if (isOwnAddress(url)) return ownAddress(request);
      const headers = new Headers({ 'access-control-allow-origin': allowedOrigin(origin), 'vary': 'Origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      const reply = (body: string | null, status = 200) => new Response(body, { status, headers });
      if (url.pathname === OWNER_OVERFLOW_PROBE_PATH) {
        const denied = await overflowProbeDenied(request, env);
        if (denied) return denied;
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(new Request(request.url, {
            method: 'POST', headers: { authorization: request.headers.get('authorization')! },
          }));
          // The 202 and 409 replies have no body, so they get no content type (Neon, #473).
          const type = response.headers.get('content-type');
          return new Response(response.body, { status: response.status, headers: {
            ...privateOwnerHeaders, ...(type ? { 'content-type': type } : {}),
          } });
        } catch { return ownerRoutesError('archive-unavailable', 503); }
      }
      if (url.pathname === OWNER_HISTORY_PATH || url.pathname === OWNER_ROUTES_PATH) {
        // Owner scripts only: no browser CORS grant, token URL, demand poll or public caching.
        const isRoutes = url.pathname === OWNER_ROUTES_PATH;
        const denied = await ownerAuthorization(request, env.OWNER_HISTORY_SECRET);
        if (denied) return isRoutes && denied.status === 404 ? ownerRoutesError('unauthorized', 401) : denied;
        if (origin) return ownerRoutesError('Origin not allowed', 403);
        if (request.method !== 'GET') return ownerRoutesError('Method not allowed', 405);
        if (!(isRoutes ? ownerRoutesQuery(url) : ownerQuery(url))) return ownerRoutesError('Invalid query', 400);
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(new Request(request.url, { headers: { authorization: request.headers.get('authorization')! } }));
          return new Response(response.body, { status: response.status, headers: { ...privateOwnerHeaders, 'content-type': 'application/json' } });
        } catch { return ownerRoutesError(isRoutes ? 'rollup-unavailable' : 'History unavailable', 503); }
      }
      // A scene is hundreds of tiles, so they have a limit of their own; they never reach the feed object.
      if (url.pathname.startsWith(EARTH_TILES)) return earthTile(request, env);
      // Before anything reaches the feed object, which every rider shares (roadmap B7).
      if (await tooManyRequests(request, env.PUBLIC_READS)) { headers.set('retry-after', '60'); return reply('Too many requests', 429); }
      if (origin && !isDaleOrigin(origin) && (url.pathname !== ROAD_PATH || request.method === 'OPTIONS')) {
        if (url.pathname === ROAD_PATH) return Response.json({ error: 'routing_origin' }, { status: 403, headers });
        return reply('Origin not allowed', 403);
      }
      if (isFleetOrRailTimesPath(url.pathname) && request.method !== 'GET' && request.method !== 'OPTIONS') {
        headers.set('allow', 'GET');
        return reply('Method not allowed', 405);
      }
      if (request.method === 'OPTIONS') {
        headers.set('access-control-allow-methods', 'GET, POST, DELETE'); headers.set('access-control-allow-headers', 'content-type'); headers.set('access-control-max-age', '600');
        return reply(null, 204);
      }
      if (url.pathname === ROAD_PATH) {
        const response = await roadTimes(request, env);
        headers.set('content-type', 'application/json');
        return new Response(response.body, { status: response.status, headers });
      }
      if (url.pathname === EARTH_ROOT) {
        const response = await earthRoot(request, env);
        headers.set('content-type', 'application/json');
        return new Response(response.body, { status: response.status, headers });
      }
      if (url.pathname === ROAD_AHEAD_PATH) {
        const response = await roadAhead(request, env);
        headers.set('content-type', 'application/json');
        return new Response(response.body, { status: response.status, headers });
      }
      if (Object.hasOwn(chargerRoutes, url.pathname)) {
        const response = await chargerRoutes[url.pathname]!(request, env);
        headers.set('content-type', 'application/json');
        return new Response(response.body, { status: response.status, headers });
      }
      if (url.pathname === '/v1/ride-alerts' || url.pathname.startsWith('/v1/ride-alerts/')) {
        // Locked-phone stop alerts (#176 step C): JSON in and out, never cached, and writes only from Dale's own page.
        headers.set('content-type', 'application/json');
        const fail = (error: string, status: number) => reply(JSON.stringify({ v: 1, error }), status);
        const method = rideMethod(url.pathname);
        if (!method) return fail('unknown', 404);
        if (request.method !== method) return fail('method', 405);
        if (method !== 'GET' && !origin) return fail('origin', 403);
        if (method === 'POST' && !/^application\/json(\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return fail('invalid', 400);
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(request);
          if (response.status === 204) { headers.delete('content-type'); return reply(null, 204); }
          return reply(await response.text(), response.status);
        } catch { return reply(JSON.stringify({ v: 1, available: false }), 503); }
      }
      if (request.method !== 'GET') return reply('Method not allowed', 405);
      if (url.pathname === TROUBLE_PATH) {
        headers.set('content-type', 'application/json');
        const unavailable = () => reply(JSON.stringify({ status: 'not-ready' }), 503);
        if (env.TRANSIT_TROUBLE !== 'on') return unavailable();
        if (url.search) return reply(null, 400);
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(request);
          if (response.status !== 200) return unavailable();
          // Read the body first, so a failed read never leaves a cacheable header on the 503 (CodeRabbit on #380).
          const body = await response.text();
          headers.set('cache-control', 'public, max-age=600');
          return reply(body);
        } catch { return unavailable(); }
      }
      if (url.pathname === '/health') { headers.set('content-type', 'application/json'); return reply(JSON.stringify({ v: 1, feedVersion: ds.meta.feedVersion, source: LIVE_SOURCE })); }
      if (url.pathname === '/v1/schedule' && url.searchParams.has('extra')) {
        if (url.searchParams.get('extra') !== 'rescue') return reply('Not found', 404);
        if (url.searchParams.get('feedVersion') !== ds.meta.feedVersion) return reply('Feed mismatch', 409);
        if (!rescue) return reply('Rescue schedule unavailable', 404);
        headers.set('content-type', 'application/json');
        headers.set('cache-control', 'public, max-age=300');
        return reply(rescue);
      }
      if (url.pathname === '/v1/schedule' || url.pathname === '/v2/schedule' || url.pathname === '/v1/schedule-version') {
        if (url.pathname !== '/v1/schedule' && url.search) return reply('Invalid schedule query', 400);
        // A failed hash must not stay cached for the life of the isolate; the next request retries.
        scheduleVersion ??= sha256Hex(schedule).catch(error => { scheduleVersion = undefined; throw error; });
        // A failed hash answers 503 with the usual headers instead of an uncaught error the phone would read as offline.
        let version: string;
        try { version = await scheduleVersion; } catch { return reply('Schedule version unavailable', 503); }
        if (url.pathname === '/v1/schedule') {
          const tag = '"' + version + '"';
          headers.set('etag', tag);
          headers.set('cache-control', 'public, no-cache');
          const tags = request.headers.get('if-none-match')?.split(',') ?? [];
          if (tags.some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === tag)) return reply(null, 304);
          headers.set('content-type', 'application/json');
          return reply(schedule);
        }
        headers.set('content-type', 'application/json');
        if (url.pathname === '/v2/schedule') {
          headers.set('cache-control', 'public, no-cache');
          return reply(smallSchedule ??= JSON.stringify(packSchedule(ds, version)));
        }
        return reply(JSON.stringify({ v: 1, version }));
      }
      if (url.pathname === '/v1/geometry') {
        if (url.searchParams.get('feedVersion') !== ds.meta.feedVersion) return reply('Feed mismatch', 409);
        if (!geometry) return reply('Geometry unavailable', 404);
        headers.set('content-type', 'application/json');
        headers.set('cache-control', 'public, max-age=300');
        return reply(geometry);
      }
      if (url.pathname === '/v1/earlier-buses') {
        if (env.EARLIER_BUSES !== 'public') return reply('Not found', 404);
        if (request.url.length > 512 || !parseEarlierQuery(url.searchParams, ds)) return reply('Invalid earlier buses query', 400);
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(request);
          headers.set('content-type', 'application/json');
          return reply(await response.text(), response.status);
        } catch { return reply('Earlier buses unavailable', 503); }
      }
      if (url.pathname === '/v1/arrival-confidence') {
        // Read-only aggregates (docs/ARRIVAL_CONFIDENCE.md). Strict input; no upstream call is possible on this path.
        // Off until the owner decides the NJ Transit terms question; aggregates still build privately.
        if (env.ARRIVAL_CONFIDENCE !== 'public') return reply('Not found', 404);
        if (request.url.length > 512 || !parseConfidenceQuery(url.searchParams, ds)) return reply('Invalid arrival confidence query', 400);
        try {
          const response = await env.FEED.get(env.FEED.idFromName('corridor-v1')).fetch(request);
          // Read the body before marking it cacheable, so a failed read never returns a cacheable 503.
          const body = await response.text();
          headers.set('content-type', 'application/json');
          if (response.status === 200) headers.set('cache-control', 'public, max-age=600');
          return reply(body, response.status);
        } catch { return reply('Arrival confidence unavailable', 503); }
      }
      if (!isFleetOrRailTimesPath(url.pathname) && !['/v1/live', '/v1/status', '/v1/departures', '/v1/collection', '/v1/rail', '/v1/gates', '/v1/pabt-gates', BUSES_PATH, STATS_PATH, LATEST_PATH, FORECAST_PATH, OLD_FORECAST_PATH].includes(url.pathname)) return reply('Not found', 404);
      if (url.pathname === BUSES_PATH && url.search) return reply('Invalid buses query', 400);
      if (isFleetPath(url.pathname) && hasQuery(url)) return reply('Invalid fleet query', 400);
      if (url.pathname === LIVE_TRAINS_PATH && hasQuery(url)) return reply('Invalid trains query', 400);
      if (url.pathname === LIVE_PATH && hasQuery(url)) return reply('Invalid PATH query', 400);
      if (url.pathname === LATEST_PATH && hasQuery(url)) return reply('Invalid latest query', 400);
      if (isForecastPath(url.pathname) && hasQuery(url)) return reply('Invalid forecast query', 400);
      if (url.pathname === STATS_PATH && url.search) return reply('Invalid stats query', 400);
      if (url.pathname === '/v1/gates' && url.search) return reply('Invalid gates query', 400);
      if (url.pathname === '/v1/pabt-gates') {
        const keys = [...url.searchParams.keys()], route = url.searchParams.get('route');
        if (keys.some(k => k !== 'route') || keys.length > 1 || (route !== null && !/^[0-9A-Z]{1,5}$/.test(route))) return reply('Invalid route', 400);
      }
      if (url.pathname === '/v1/rail') {
        const station = url.searchParams.get('station');
        if (!station || !Object.hasOwn(RAIL_STATIONS, station) || [...url.searchParams.keys()].length !== 1) return reply('Invalid station', 400);
      }
      if (url.pathname === '/v1/departures') {
        try { if (request.url.length > 16_384) return reply('Invalid departures', 400); readWorkerDepartures(ds, url.searchParams.get('q')); } catch { return reply('Invalid departures', 400); }
      }
      const trip = url.searchParams.get('trip'), date = url.searchParams.get('date'), vehicle = url.searchParams.get('vehicle');
      if (url.pathname === '/v1/live' && (!trip || !trips.has(trip) || !date || !validServiceDate(date) || !isServiceActive(ds.calendars[trips.get(trip)!.serviceId], date) || (vehicle !== null && !validVehicleId(vehicle)))) return reply('Invalid trip', 400);
      try {
        const id = env.FEED.idFromName('corridor-v1');
        const response = await env.FEED.get(id).fetch(request);
        headers.set('content-type', 'application/json');
        const body = await response.text();
        if (url.pathname === LATEST_PATH && response.ok) headers.set('cache-control', 'public, max-age=30');
        if (isForecastPath(url.pathname) && response.ok) headers.set('cache-control', 'public, max-age=1800');
        if (response.ok && (isFleetOrRailTimesPath(url.pathname) || ['/v1/live', '/v1/departures', '/v1/rail', '/v1/collection', BUSES_PATH].includes(url.pathname))) {
          headers.set(LIVE_ANSWERED_AT_HEADER, String(Date.now()));
          headers.set('access-control-expose-headers', LIVE_ANSWERED_AT_HEADER);
        }
        if (url.pathname === STATS_PATH && response.status === 200) {
          headers.append('vary', 'Accept');
          const cache = response.headers.get('cache-control');
          if (cache === 'public, max-age=60') headers.set('cache-control', cache);
        } else if (url.pathname === STATS_PATH && response.status === 503) {
          const retry = response.headers.get('retry-after');
          if (retry === '60') headers.set('retry-after', retry);
        }
        if (isFleetPath(url.pathname)) {
          if (response.status === 200) headers.set('cache-control', FLEET_CACHE);
        }
        if (isRailTimesPath(url.pathname) && response.ok && response.headers.get('cache-control') === LIVE_TRAINS_CACHE) {
          headers.set('cache-control', LIVE_TRAINS_CACHE);
        }
        if (isFleetOrRailTimesPath(url.pathname) && response.status === 503) headers.set('retry-after', '60');
        return reply(body, response.status);
      } catch {
        if (isFleetOrRailTimesPath(url.pathname)) headers.set('retry-after', '60');
        return reply('Live feed unavailable', 503);
      }
    },
  };
}
