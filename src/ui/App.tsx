import { offerAlternatives } from '../domain/alternatives';
import { byId } from '../domain/datasetIndex';
import { routeNumber, routeLabel, routeHeadsign, isTurnpikeExpress } from '../domain/routeDisplay';
import { BilingualButtons, ButtonLabel } from './BilingualButtons';
import { HomePhotoProvider, HomePhotoSettings } from './HomePhoto';
import { chooseOpeningSlogan } from '../domain/openingSlogan';
import { useCommuteChanges } from './useCommuteChanges';
import { CommuteChanges } from './CommuteChanges';
import { useDepartureDistances } from './useDepartureDistances';
import { RouteDistance } from './RouteDistance';
import type { ReportedRouteDistance } from '../domain/routeDistance';
import { AppHeader } from './AppHeader';
import { cityBoardingStops, cityStopGroups, matchesOtherWay, stopBounds, type Bound } from '../domain/cityStops';
import { FavoriteCommutePicker, type CommutePickEnd } from './CommutePicker';
import { backFromSignIn } from '../charge/backFromSignIn';
import { SignText } from './SignText';
import { useFitWords } from './useFitWords';
import { DepartureTimes } from './DepartureTimes';
import { UsualArrival, UsualRange } from './UsualRange';
import { versionParts } from './versionPill';
import { ARRIVAL_KEY, gpsDestinationArrival, observedDestinationArrival, readLastArrival, saveLastArrival } from '../domain/destinationArrival';
import { lockedRideGpsPass } from '../domain/lockedRideGps';
import { ArrivalResult } from './DestinationArrival';
import { Fragment, lazy, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { dataStrings } from './dataStrings';
import { carStrings } from './carStrings';
import { stormStrings } from './stormStrings';
import { demoDataset, demoUsualGates } from '../data/demo';
import type { DriveDirection } from '../domain/crossingForecast';
import { parseDataset, withTownNames } from '../domain/dataset';
import { checkDirection, destinationsFrom, hasStopLocations, searchStops } from '../domain/direction';
import { briefingSelectionKnown } from '../domain/commuteBriefing';
import { holdUpdates, reloadWhenSafe } from '../data/appUpdate';
import { addFavorite, favoriteLeg, isGeneratedFavoriteLabel, loadFavorites, moveFavorite, removeFavorite, renameFavorite, saveFavorites, setLeavePlan, type Favorite } from '../domain/favorites';
import { ARRIVE_BY_WINDOW_MS, arriveByDeadline, arriveByPick, canWalkTo, catchable, earliestArrival, leaveAdvice, MAX_CUSHION_MIN, MAX_WALK_MIN, type LeaveOption, type LeavePlan } from '../domain/leaveBy';
import { nextExpress, upcomingExpresses } from '../domain/nextExpress';
import { farDayLabel } from './nextExpressTime';
import { NextExpressLine } from './NextExpressLine';
import { noteLive } from '../domain/notLeft';
import { onTimeState } from '../domain/onTime';
import { fareBetween, tripZones } from '../domain/fare';
import { homeboundReversed } from '../domain/inNewYork';
import { alightableIndex, dropIndex, isNyTerminal, samePlace } from '../domain/place';
import { gateFor, type GateAnswer, type GatePosting } from '../domain/gate';
import { checkPrintedGate, gateServiceTime } from '../data/printedGateCheck';
import { isNjtHoliday } from '../domain/holidays';
import { clampFutureStamps, createBusSession, reduceBusSession, terminalIndicesFor, passedEvidence, type BusSession, type BusSessionEvent } from '../domain/busLock';
import { forgetLock, loadLock, saveLock, savedSessions, type SavedLock } from '../domain/lockStore';
import { clearHistory, historyDayType, loadHistory, pruneHistory, recordSession, sameHistory, summarize, type PastReport } from '../domain/reportHistory';
import { cacheDepartureLists, departuresOn, nextDepartures, tripArrivalAt, tripStopTimes } from '../domain/schedule';
import { addDays, clockChangeBetween, formatTime12, localYmd, weekdayIndex } from '../domain/time';
import { useNow } from './useNow';
import { onServerClockChange, serverOffset } from '../data/appClock';
import type { Dataset, Departure, Stop } from '../domain/types';
import type { RescueOption } from '../domain/rescue';
import { displayStopName, nyTerminalName, strings, type Lang, type Strings } from './i18n';
import { BoardingCheck } from './BoardingCheck';
import { boardingInfo, destinationGroups } from '../domain/stopInfo';
import { StopChoice } from './StopChoice';
import { StopSign } from './StopSign';
import { TourGuide } from './TourGuide';
import { NearMe } from './NearMe';
import { OpenLiveMap } from './openLiveMap';
import { ArrowRight, BetaPill, GpsSign, BusIcon, RescueIcon, DirectionPanel, FilterIcon, Pin, MinutesTile, StatusPill, DataTabs, TabBar, type DirectionChoice, type Tab } from './Dashboard';
import { HomeConnection } from './HomeConnection';
import { stopLabel } from './StripMap';
import type { VehicleObservation } from '../domain/lock';
import { Rescue } from './Rescue';
import { PennGuide, useJourneyChecklist, type JourneyModel } from './PennGuide';
import { TravelModeSelector } from './TravelModeSelector';
import { RiderGuide } from './RiderGuide';
import { TicketGuide } from './TicketGuide';
import { DEFAULT_SKIN, SkinBackdrop, type Skin } from './SkinBackdrop';
import { BusLockPanel } from './BusLockPanel';
import { HowSure } from './HowSure';
import { BusCheck } from './BusCheck';
import { busCheckStrings } from './busCheckStrings';
import { EarlierBuses, EarlierBusList, type EarlierSelection } from './EarlierBuses';
import { TripNotices } from './TripNotices';
import { FollowBus, FollowStops, type FollowOrigin } from './FollowBus';
import type { EarlierBus } from '../domain/earlierBuses';
import { liveApiUrl, type LiveBusSnapshot } from '../domain/liveBus';
import { setItemNoted, useSaveRefused } from './phoneSave';
import { checkLoadedSchedule, loadLiveSchedule, mayReloadForSchedule } from '../data/liveSchedule';
import { useLiveBus, type LiveRequestState } from './useLiveBus';
import { LiveBusStatus } from './LiveBusStatus';
import { MyBusFallback } from './MyBusFallback';
import { useLiveGates } from './useLiveGates';
import { followedGateKnown, useGateAlert, watchedGateBus } from './useGateAlert';
import { useInNewYork } from './useInNewYork';
import { usePabtBoard } from './usePabtBoard';
import { boardSavedAt, withBoard } from '../domain/pabtBoard';
import { FollowedGateLine, GateAlertBanner } from './GateAlertBanner';
import { useLiveDepartures } from './useLiveDepartures';
import { departureEvidence, departureKey, requestFor, type DepartureEvidence } from '../domain/liveDepartures';
import { upcomingCandidates, upcomingRequests, selectUpcoming, type UpcomingSet } from '../domain/upcoming';
import { LastReturnCard } from './LastReturnCard';
import { LazyScreen } from './LazyScreen';
// Get me to New York stays in the main bundle: the offline cache saves only files the page names, and it must open offline.
import { NyNow } from './NyNow';
import { PabtBoard } from './PabtBoard';
import { stopSignRoutes } from '../domain/stopSign';
import { PastReports } from './PastReports';
import { LockedAlertsSetting } from './LockedAlertsSetting';
import { useLockedRideAlerts } from './lockedRideAlerts';
import { stripStopDirection } from '../domain/stopDirection';

const LiveMap = lazy(() => import('./LiveMap'));
const DataUsage = lazy(() => import('./DataUsage').then(({ DataUsage }) => ({ default: DataUsage })));
const Stats = lazy(() => import('./Stats').then(({ Stats }) => ({ default: Stats })));
const SavedData = lazy(() => import('./SavedData').then(({ SavedData }) => ({ default: SavedData })));
/** Back from Google's sign-in, which the Charge tab started. */
const signingIn = backFromSignIn();
// Its own module, managed apart from the rest of Dale: this is the only way in (docs/CHARGERS.md, D132).
const ChargeTab = lazy(() => import('../charge/ChargeTab').then(({ ChargeTab }) => ({ default: ChargeTab })));
const CarTab = lazy(() => import('./CarTab').then(({ CarTab }) => ({ default: CarTab })));
const StormCenter = lazy(() => import('./StormCenter').then(({ StormCenter }) => ({ default: StormCenter })));

interface Settings { lang: Lang; count: 3 | 5; skin: Skin; liveMotion: boolean; bilingualButtons: boolean; rotateSlogans: boolean }
interface Leg { fromStopId: string; toStopId: string; routeIds: string[] }
interface ActiveLock { dep: Departure; leg: Leg; session: BusSession; origin?: FollowOrigin }
type RescueScreen = { name: 'rescue'; fromStopId: string; homeStopId: string; usualRouteId?: string; label: 'home' | 'other' };
type Screen =
  | { name: 'home' }
  | { name: 'search'; nearMe?: boolean }
  | { name: 'schedules' }
  | { name: 'gates' }
  | { name: 'commute'; favoriteId: string; reversed: boolean; end: CommutePickEnd; level: 'city' | 'stop' }
  | { name: 'timetable'; leg: Leg; title: string; date?: string }
  | { name: 'departure'; dep: Departure; leg: Leg }
  | { name: 'earlier'; selection: EarlierSelection }
  | { name: 'locked-trip'; sessionId: string; dep: Departure; leg: Leg }
  | { name: 'settings' }
  | { name: 'about' }
  | { name: 'live-map' }
  | { name: 'data' }
  | { name: 'stats' }
  | { name: 'recorded' }
  | { name: 'storm' }
  | { name: 'car' }
  | { name: 'charge' }
  | { name: 'data-feed'; source: string }
  | { name: 'guide' }
  | { name: 'penn'; railOnly?: boolean }
  | { name: 'boarding'; dep: Departure; leg: Leg }
  | { name: 'ny-now'; rescue: RescueScreen }
  | RescueScreen;

const rawStore = (() => { try { return window.localStorage; } catch { return undefined; } })();
const NY_NOW = import.meta.env.VITE_NY_NOW === '1';
/** Spanish is paused (Jeff, Dec 21, 2026): hidden and ignored in the real app; the test build turns it on so the strings stay tested. */
const SPANISH_ON = import.meta.env.VITE_SPANISH === '1';
const CONTACT_EMAIL = import.meta.env.VITE_CONTACT_EMAIL?.trim();
const LIVE_API = liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV);
const sourceParams = new URLSearchParams(location.search);
// Owner decision 2026-11-12: NJ Transit's official schedule from Dale's private server is the default
// wherever that server is configured. The printed timetable stays one tap away and is remembered once chosen.
const liveMode = !sourceParams.has('demo') && (sourceParams.has('live') || (!!LIVE_API && !sourceParams.has('printed') && (() => {
  try { return rawStore?.getItem('arriba.source.v1') !== 'printed'; } catch { return true; }
})()));
try {
  if (sourceParams.has('live') && LIVE_API) rawStore?.setItem('arriba.source.v1', 'live');
  if (sourceParams.has('printed')) rawStore?.setItem('arriba.source.v1', 'printed');
} catch { /* A blocked preference never prevents opening a source explicitly. */ }
// The rider confirms current GTFS stops when first using live mode. Never rewrite printed favorites/locks.
const storageKey = (key: string) => liveMode && ['arriba.favorites.v1', 'arriba.lock.v1', ARRIVAL_KEY].includes(key) ? key + '.g2' : key;
const store = rawStore ? {
  getItem: (key: string) => rawStore.getItem(storageKey(key)),
  setItem: (key: string, value: string) => setItemNoted(() => rawStore, storageKey(key), value),
  removeItem: (key: string) => rawStore.removeItem(storageKey(key)),
} : undefined;
/** How many screens above home the browser's history is at (an older Dale saved `true` for its single marker). */
const historyMark = (): number => Number((history.state as { dale?: number | true } | null)?.dale ?? 0);
const MOVE_DONE_KEY = 'arriba.printedMoveDone.v1';
function sourceHref(live: boolean): string {
  const url = new URL(location.href);
  url.searchParams.delete('demo'); url.searchParams.delete(live ? 'printed' : 'live');
  url.searchParams.set(live ? 'live' : 'printed', '1');
  return url.pathname + url.search;
}

const readSettings = (): Settings => {
  try {
    const s = JSON.parse(store?.getItem('arriba.settings.v1') ?? '{}') as Partial<Settings>;
    return { bilingualButtons: SPANISH_ON && s.bilingualButtons === true, rotateSlogans: s.rotateSlogans === true, lang: SPANISH_ON && s.lang === 'es' ? 'es' : 'en', count: s.count === 5 ? 5 : 3, liveMotion: s.liveMotion !== false, skin: DEFAULT_SKIN };
  } catch { return { lang: 'en', count: 3, skin: DEFAULT_SKIN, liveMotion: true, bilingualButtons: false, rotateSlogans: false }; }
};

// One choice per page lifetime, shared by loading/retry/navigation mounts. No timers or visibility handlers.
const openingSettings = readSettings();
const openingSloganIndex = openingSettings.rotateSlogans ? chooseOpeningSlogan(store, strings.en.slogans.candidates.length + 1) : 0;

type DatasetState =
  | { status: 'loading' }
  | { status: 'error' }
  /** `fromCache` when the service worker answered from its saved copy; `savedAt` (ms) when it knows when that copy was saved. */
  | { status: 'ready'; ds: Dataset; fromCache?: boolean | undefined; savedAt?: number | undefined; checkedAt?: number; check?: ScheduleCheck };

/** A saved copy the server has not confirmed: still 'asking' (too early to call the network slow), or a 'newer' one is saved and waits for a reload. 'unsaved': this phone would not keep the current schedule. */
type ScheduleCheck = 'asking' | 'newer' | 'unsaved' | undefined;

/** The app gives up on a load after this long even without a service worker (first visit, slow tunnel). */
const LOAD_TIMEOUT_MS = 15_000;
const SCHEDULE_CHECK_MS = 10 * 60_000;
/** While the page says the network is slow, ask again this often so the warning goes away once the network is back. */
const SCHEDULE_RETRY_MS = 60_000;
/** The saved schedule opens after 0.8 s without an answer. The server often needs a second, so the network is called slow only after this much more. */
const SLOW_NETWORK_MS = 3_000;
const RELOADED_FOR_KEY = 'dale.scheduleReload.v1';

/** The server confirmed the schedule on screen: it is no longer just a saved copy. */
const confirmed = (prev: DatasetState): DatasetState => prev.status === 'ready' ? { ...prev, fromCache: false, check: undefined, checkedAt: Date.now() } : prev;

function reloadForSchedule(version: string) {
  let store: Storage;
  try { store = sessionStorage; } catch { return; } // without a way to remember, never risk reloading over and over
  if (mayReloadForSchedule(store, RELOADED_FOR_KEY, version)) reloadWhenSafe();
}

/**
 * Loads the published schedule. The invented demo is used only with `?demo` or when no real dataset is
 * published (404); a slow or failed load is an error with a retry, never silently the demo.
 */
function useDataset(): [DatasetState, () => void] {
  const demo = useMemo(() => new URLSearchParams(location.search).has('demo'), []);
  const [state, setState] = useState<DatasetState>(demo ? { status: 'ready', ds: demoDataset } : { status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (demo) return;
    let live = true;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), LOAD_TIMEOUT_MS);
    setState({ status: 'loading' });
    if (liveMode) {
      const refreshCtl = new AbortController();
      loadLiveSchedule(LIVE_API, ctl.signal, refreshCtl.signal).then(async ({ refresh, unsaved, ...s }) => {
        clearTimeout(timer);
        if (!live) return;
        setState({ status: 'ready', ...s, ds: withTownNames(s.ds), check: refresh ? 'asking' : unsaved ? 'unsaved' : undefined });
        if (!refresh) return;

        const settled = (check: ScheduleCheck) => setState((prev) => prev.status === 'ready' ? { ...prev, check } : prev);
        const slow = setTimeout(() => { if (live) settled(undefined); }, SLOW_NETWORK_MS);
        const result = await refresh;
        clearTimeout(slow);
        if (!live) return;
        // The saved copy stays marked as saved unless the server confirms it; a newer schedule waits for a safe reload.
        if (typeof result === 'object') { settled('newer'); reloadForSchedule(result.version); }
        else if (result === 'same') setState(confirmed);
        else settled(result === 'unsaved' ? 'unsaved' : undefined);
      })
        .catch(() => { if (live) setState({ status: 'error' }); }).finally(() => clearTimeout(timer));
      return () => { live = false; ctl.abort(); refreshCtl.abort(); clearTimeout(timer); };
    }
    fetch(`${import.meta.env.BASE_URL}data/corridor.json`, { signal: ctl.signal })
      .then(async (r): Promise<DatasetState> => {
        if (r.status === 404) return { status: 'ready', ds: demoDataset };
        if (!r.ok) throw new Error(String(r.status));
        const d = withTownNames(parseDataset(await r.json()));
        const fromCache = r.headers.get('x-arriba-from-cache') === '1';
        // Copies saved by older service workers have no x-arriba-saved-at; the server's Date header is the next best.
        const raw = r.headers.get('x-arriba-saved-at');
        const at = raw ? Number(raw) : Date.parse(r.headers.get('date') ?? '');
        return { status: 'ready', ds: d, fromCache, savedAt: fromCache && Number.isFinite(at) && at > 0 ? at : undefined };
      })
      .then((s) => { if (live) setState(s); })
      .catch(() => { if (live) setState({ status: 'error' }); })
      .finally(() => clearTimeout(timer));
    return () => { live = false; ctl.abort(); clearTimeout(timer); };
  }, [demo, attempt]);
  // The server's schedule can change while Dale stays open (a home-screen app is rarely closed). Live buses are
  // matched to one schedule, so an old one silently loses them: reload at the next safe moment, a few tries per version.
  const watching = liveMode && !demo && state.status === 'ready';
  const unconfirmed = state.status === 'ready' && !!state.fromCache && !state.check;
  useEffect(() => {
    if (!watching) return;
    let live = true;
    let last = Date.now();
    const check = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < (unconfirmed ? SCHEDULE_RETRY_MS : SCHEDULE_CHECK_MS)) return;
      last = Date.now();
      void checkLoadedSchedule(LIVE_API).then((answer) => {
        if (!live || !answer) return;
        if (answer === 'same') { if (unconfirmed) setState(confirmed); } else reloadForSchedule(answer.newer);
      });
    };
    document.addEventListener('visibilitychange', check);
    const timer = setInterval(check, 60_000);
    return () => { live = false; document.removeEventListener('visibilitychange', check); clearInterval(timer); };
  }, [watching, unconfirmed]);
  return [state, () => setAttempt((n) => n + 1)];
}

let askedToKeep = false;
/** Once per page: ask the browser to keep Dale's saved trips and schedule when the phone runs low on space. */
function keepSavedData() {
  if (askedToKeep) return;
  askedToKeep = true;
  void (async () => {
    try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch { /* best effort */ }
  })();
}

/** Shared appearance/language preferences also apply before schedule data is available. */
function useSettings() {
  const [settings, setSettings] = useState<Settings>(readSettings);
  // Only a rider's own change is saved (`change`): never the defaults of a first start, which would keep out the ones
  // brought from Dale's old address (D147), and never another tab's, which has saved them.
  // Settings this tab changed but could not save yet; they are kept until a save succeeds.
  const pending = useRef(new Set<keyof Settings>());
  const withPending = (base: Settings, from: Settings): Settings => {
    const merged = { ...base };
    for (const k of pending.current) (merged as Record<keyof Settings, unknown>)[k] = from[k];
    return merged;
  };
  useEffect(() => {
    // Another open tab saved settings: adopt them, so this tab's next save cannot undo that change.
    const sync = (event: StorageEvent) => {
      if (event.key !== 'arriba.settings.v1') return;
      setSettings((prev) => {
        // This tab's changes that this browser refused to save stay on screen.
        return withPending(readSettings(), prev);
      });
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  // A change here saves only the settings the rider changed, on top of what is stored right now,
  // so a save from another tab that this tab has not heard about yet is kept (#106, #171 r4593163990).
  const change = useCallback((next: Settings) => {
    const changed = (Object.keys(next) as (keyof Settings)[]).filter((k) => next[k] !== settings[k]);
    if (changed.length === 0) return;
    let base = settings;
    try { const raw = store?.getItem('arriba.settings.v1'); if (raw != null) { JSON.parse(raw); base = readSettings(); } } catch { /* unreadable: keep this tab's values */ }
    for (const k of changed) pending.current.add(k);
    const merged = withPending(base, next);
    try { setItemNoted(() => store, 'arriba.settings.v1', JSON.stringify(merged)); pending.current.clear(); } catch { /* not saved: kept as pending */ }
    setSettings(merged);
  }, [settings]);
  useEffect(() => {
    document.documentElement.lang = settings.lang;
    document.documentElement.dataset.skin = settings.skin;
    document.documentElement.dataset.look = settings.skin;
    document.documentElement.dataset.liveMotion = settings.liveMotion ? 'on' : 'off';
  }, [settings]);
  return [settings, change] as const;
}

type AvailableGuide = 'guide' | 'penn';
export function App() {
  return <HomePhotoProvider><AppContent /></HomePhotoProvider>;
}

function AppContent() {
  const [data, retry] = useDataset();
  const [guide, setGuide] = useState<AvailableGuide | undefined>();
  const [offlineAbout, setOfflineAbout] = useState(false);
  const journey = useJourneyChecklist(sourceParams.has('demo') || (data.status === 'ready' && !!data.ds.meta.demo));
  const returning = useRef(false);
  useEffect(() => {
    if (returning.current && !guide && data.status === 'ready') {
      const target = document.querySelector<HTMLElement>('main h1, main button');
      if (target) { if (target.tagName === 'H1') target.tabIndex = -1; target.focus(); }
      returning.current = false;
    }
  }, [guide, data.status]);
  if (data.status !== 'ready' || guide || offlineAbout) return <LoadScreen status={data.status} onRetry={retry} guide={guide}
    about={offlineAbout} onAbout={setOfflineAbout}
    journey={journey} onGuide={(value) => { if (value === 'penn') journey.selectMode('train'); setGuide(value); }} onBack={() => { returning.current = true; setGuide(undefined); }} />;
  return <Main ds={data.ds} fromCache={data.fromCache} scheduleCheck={data.check} savedAt={data.savedAt} checkedAt={data.checkedAt} journey={journey} />;
}

function LoadScreen({ status, onRetry, guide, onGuide, onBack, journey, about, onAbout }: {
  status: DatasetState['status']; onRetry: () => void; guide?: AvailableGuide;
  onGuide: (guide: AvailableGuide) => void; onBack: () => void; journey: JourneyModel;
  about: boolean; onAbout: (open: boolean) => void;
}) {
  const [settings, setSettings] = useSettings();
  const t = strings[settings.lang];
  const content = useRef<HTMLElement>(null);
  const lastGuide = useRef<AvailableGuide | undefined>(undefined);
  const busButton = useRef<HTMLButtonElement>(null), pennButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (guide) {
      const heading = content.current?.querySelector('h1');
      if (heading) { heading.tabIndex = -1; heading.focus(); }
    } else if (lastGuide.current) {
      (lastGuide.current === 'penn' ? pennButton : busButton).current?.focus();
    }
    lastGuide.current = guide;
  }, [guide]);
  return (
    <BilingualButtons enabled={settings.bilingualButtons} lang={settings.lang}><div className={`app${settings.bilingualButtons ? ' bilingual-buttons' : ''}`}>
      <SkinBackdrop skin={settings.skin} later={status === 'loading'} />
      <AppHeader rail={!about && guide === 'penn'}>
        {(about || guide === 'guide') && <button className="icon-btn" aria-label={t.back} onClick={about ? () => onAbout(false) : onBack}>‹</button>}
        <span className="wordmark" role="img" aria-label="Dale!">DALE<span className="bang" aria-hidden="true">!</span></span>
        {!about && guide === 'penn' && <button className="icon-btn" aria-label={t.back} onClick={onBack}>‹</button>}
        {SPANISH_ON && <div className="choice-list">
          <button className="chip" lang="en" aria-pressed={settings.lang === 'en'} onClick={() => setSettings({ ...settings, lang: 'en' })}>English</button>
          <button className="chip" lang="es" aria-pressed={settings.lang === 'es'} onClick={() => setSettings({ ...settings, lang: 'es' })}>Español</button>
        </div>}
      </AppHeader>
      <main ref={content}>
        {about ? <UnavailableScheduleAbout t={t} lang={settings.lang} /> : <>
            <TravelModeSelector mode={guide === 'penn' ? 'train' : 'bus'} t={t} trainRef={pennButton}
              onChange={(mode) => { if (mode === 'train') onGuide('penn'); else onBack(); }} />
            {liveMode && <p className="backup-link"><a className="link" href={sourceHref(false)}>{t.live.backup}</a></p>}
            <div className="warn">
              <p role={status === 'error' ? 'alert' : 'status'}>{status === 'error' ? t.loadFailed : status === 'ready' ? t.scheduleReady : t.loading}</p>
              {status === 'error' && <><button className="primary" onClick={onRetry}><ButtonLabel translate={other => other.retry}>{t.retry}</ButtonLabel></button><MyBusFallback lang={settings.lang} /></>}
              {status === 'ready' && <button className="primary" onClick={onBack}><ButtonLabel translate={other => other.returnToSchedule}>{t.returnToSchedule}</ButtonLabel></button>}
            </div>
            {!guide && <section className="card"><h1>{t.offlineHelp}</h1><p>{t.offlineHelpNote}</p>
              <div className="choice-list">
                <button ref={busButton} onClick={() => onGuide('guide')}>{t.guide.title}</button>
              </div>
            </section>}
            {guide === 'guide' && <RiderGuide t={t} />}
            {guide === 'penn' && <PennGuide t={t} model={journey} railOnly lang={settings.lang} />}
        </>}
      </main>
      <SourceFooter t={t} onAbout={() => onAbout(true)} />
    </div></BilingualButtons>
  );
}

function Main({ ds, fromCache, scheduleCheck, savedAt, checkedAt, journey }: { ds: Dataset; fromCache?: boolean | undefined; scheduleCheck?: ScheduleCheck; savedAt?: number | undefined; checkedAt?: number; journey: JourneyModel }) {
  cacheDepartureLists(ds);
  const tz = ds.meta.timezone;
  const [activeLock, setActiveLock] = useState<ActiveLock | undefined>();
  const [demoAdvanceMs, setDemoAdvanceMs] = useState(0);
  const [keepAwake, setKeepAwake] = useState(true);
  // Every 10 s at least, so a leave-by countdown is never a minute optimistic for long (issue #54).
  const now = useNow(tz, activeLock ? 1000 : 10_000);
  const lockNow = now + (ds.meta.demo ? demoAdvanceMs : 0);
  const stormApi = ds.meta.demo ? undefined : LIVE_API;
  // Kept here so the Car tab comes back the way the rider left it.
  const [carDirection, setCarDirection] = useState<DriveDirection>('ToNY');
  /** A lock saved on this phone before a refresh or close, offered back (never resumed silently). */
  // Read at once (not after the first render), so a locked-phone ride saved with it is kept until the rider decides.
  const [resumable, setResumable] = useState<SavedLock<Leg> | undefined>(() => loadLock<Leg>(store, ds, now));
  const [settings, setSettings] = useSettings();
  const [favorites, setFavorites] = useState<Favorite[]>(() => loadFavorites(store));
  const commuteChanges = useCommuteChanges(LIVE_API, ds, favorites, now, fromCache, store);
  // Commutes saved with the printed timetable live under the unsuffixed key; read them only to offer the update.
  const [printedCommutes] = useState<string[]>(() => liveMode ? loadFavorites(rawStore).map(f => f.label) : []);
  // Dale cannot tell which printed commutes were re-added (different stop IDs), so the rider says when they are done.
  const [moveDone, setMoveDone] = useState(() => { try { return rawStore?.getItem(MOVE_DONE_KEY) === '1'; } catch { return false; } });
  const finishMove = () => { setMoveDone(true); try { rawStore?.setItem(MOVE_DONE_KEY, '1'); } catch { /* still hidden for this visit */ } };
  // A short history: Back returns to the screen the rider came from; going home starts over.
  const [stack, setStack] = useState<Screen[]>(signingIn && stormApi ? [{ name: 'home' }, { name: 'charge' }] : [{ name: 'home' }]);
  const screen = stack[stack.length - 1]!;
  // A newly opened screen starts at its top, and Back returns to where the rider was on the earlier screen.
  // Until Dec 13, 2026 a new screen kept the old screen's scroll position, so it could open halfway down.
  const scrollMemory = useRef(new WeakMap<Screen, number>());
  const shownStack = useRef(stack);
  useEffect(() => {
    const remember = () => { const top = shownStack.current[shownStack.current.length - 1]; if (top) scrollMemory.current.set(top, window.scrollY); };
    window.addEventListener('scroll', remember, { passive: true });
    // Dale's screens share one address, so the browser's own scroll restoring on Back would fight this.
    // When the rider leaves Dale for another site the browser takes over again, so its Back still lands where they were.
    const manual = () => { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; };
    const auto = () => { if ('scrollRestoration' in history) history.scrollRestoration = 'auto'; };
    manual();
    window.addEventListener('pagehide', auto);
    window.addEventListener('pageshow', manual);
    return () => { window.removeEventListener('scroll', remember); window.removeEventListener('pagehide', auto); window.removeEventListener('pageshow', manual); };
  }, []);
  useLayoutEffect(() => {
    const before = shownStack.current;
    shownStack.current = stack;
    if (before[before.length - 1] === screen) return;
    // The same screen with a new choice (the timetable's day) keeps its place; a different screen in its place
    // (unlocking turns the lock back into the departure) starts at the top like any new screen.
    const was = before[before.length - 1];
    if (was?.name === screen.name && before.length === stack.length && before.length > 1 && before.slice(0, -1).every((s, i) => s === stack[i])) { scrollMemory.current.set(screen, window.scrollY); return; }
    window.scrollTo(0, before.includes(screen) ? scrollMemory.current.get(screen) ?? 0 : 0);
    // The button that opened the screen is gone; without this, keyboard and screen reader focus would restart at the page top.
    if (!before.includes(screen) && document.activeElement === document.body) document.querySelector<HTMLElement>('.app header [data-back]')?.focus({ preventScroll: true });
  }, [stack, screen]);
  const justLeftFocus = useRef<{ screen: Screen; index: number } | undefined>(undefined);
  useEffect(() => {
    const target = justLeftFocus.current;
    if (target?.screen === screen) {
      document.querySelectorAll<HTMLButtonElement>('.just-left, .just-left-all')[target.index]?.focus({ preventScroll: true });
      justLeftFocus.current = undefined;
    }
  }, [screen]);
  const pickerFocus = useRef<{ favoriteId: string; end: CommutePickEnd; level: 'city' | 'stop' } | undefined>(undefined);
  useEffect(() => {
    if (screen.name !== 'home' || !pickerFocus.current) return;
    const { favoriteId, end, level } = pickerFocus.current;
    const endpoint = document.querySelector(`[data-favorite-id="${CSS.escape(favoriteId)}"] [data-end="${end}"]`);
    (endpoint?.querySelector<HTMLButtonElement>(`.${level === 'city' ? 'city-control' : 'stop-control'}`)
      ?? endpoint?.querySelector<HTMLButtonElement>('.city-control'))?.focus();
    pickerFocus.current = undefined;
  }, [screen.name]);
  const setScreen = (s: Screen) => {
    // Note the place now: the last scroll event may not have arrived before a quick tap.
    scrollMemory.current.set(screen, window.scrollY);
    setStack((st) => pushScreen(st, s));
  };
  const pushScreen = (st: Screen[], s: Screen): Screen[] => {
    if (s.name === 'home') return [s];
    const top = st[st.length - 1]!;
    // Tapping Settings (or search, or the guide) again while already there does not stack copies.
    if (top.name === s.name && ['settings', 'about', 'data', 'stats', 'recorded', 'storm', 'search', 'guide', 'penn', 'car', 'charge', 'live-map', 'schedules', 'gates'].includes(s.name)) return st;
    // Keep the history short, but never drop home at the bottom: Back must always lead home.
    return st.length >= 20 ? [st[0]!, ...st.slice(2), s] : [...st, s];
  };
  const back = () => setStack((st) => (st.length > 1 ? st.slice(0, -1) : st));
  // The bottom tab bar (#101): one navigation for every style. A tab opens its screen like the old buttons did,
  // so Back still returns to the screen the rider came from (Dashboard always starts over at home).
  const activeTab: Tab | undefined = screen.name === 'home' ? 'dashboard'
    : screen.name === 'schedules' || screen.name === 'timetable' || (screen.name === 'penn' && screen.railOnly) ? 'schedules'
    : screen.name === 'search' || screen.name === 'commute' ? 'routes' : screen.name === 'gates' ? 'gates'
    : ['stats', 'recorded', 'data', 'data-feed', 'storm'].includes(screen.name) ? 'stats' : screen.name === 'settings' ? 'household' : undefined;
  const openTab = (tab: Tab) => {
    if (tab === 'dashboard') { setScreen({ name: 'home' }); return; }
    const next: Screen = tab === 'schedules' ? { name: 'schedules' } : tab === 'routes' ? { name: 'search' } : tab === 'gates' ? { name: 'gates' } : tab === 'stats' ? { name: 'stats' } : { name: 'settings' };
    setScreen(next);
  };
  /** Update the current screen's entry (for example the timetable's chosen day) without adding history. */
  const updateTop = (s: Screen) => setStack((st) => [...st.slice(0, -1), s]);
  // The phone's or browser's own Back steps back inside Dale instead of leaving it mid-ride. Each screen above
  // home has its own numbered marker in the browser history, added when the rider opens it: Chrome on Android
  // skips the whole app if a marker is added right after a Back press, so Back never adds one. Only the number
  // is kept; no stop, trip or location is put in the URL or state.
  // The full-screen driving view counts as one more screen on top.
  const driveBack = useRef<(() => void) | undefined>(undefined);
  const [driveOpen, setDriveOpen] = useState(false);
  const onDrive = useCallback((close?: () => void) => { driveBack.current = close; setDriveOpen(!!close); }, []);
  const levels = stack.length + Number(driveOpen);
  const depth = useRef(levels);
  depth.current = levels;
  // While our own history.go() is on its way, its popstate must not pop a screen the rider opens meanwhile.
  const ownPop = useRef(false);
  const matchHistory = () => {
    if (ownPop.current) return;
    const wanted = depth.current - 1;
    for (let mark = historyMark() + 1; mark <= wanted; mark++) history.pushState({ dale: mark }, '');
    if (historyMark() > wanted) { ownPop.current = true; history.go(wanted - historyMark()); }
  };
  useEffect(matchHistory, [levels]);
  useEffect(() => {
    const onPop = () => {
      const mark = historyMark();
      if (!ownPop.current && mark < depth.current - 1) { driveBack.current?.(); setStack((st) => st.slice(0, mark + 1)); return; }
      ownPop.current = false;
      matchHistory();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [reversedIds, setReversedIds] = useState<Set<string>>(() => new Set());
  // D97: in New York the first saved trip shows the buses home. The rider's own choice is kept for when they leave.
  const inNewYork = useInNewYork(screen.name === 'home');
  const homebound = inNewYork && favorites[0] ? homeboundReversed(ds, favorites[0]) : undefined;
  const homeReversedIds = useMemo(() => {
    if (homebound === undefined) return reversedIds;
    const n = new Set(reversedIds); if (homebound) n.add(favorites[0]!.id); else n.delete(favorites[0]!.id); return n;
  }, [homebound, reversedIds, favorites]);
  const toggleReversed = (id: string) => setReversedIds((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const t = strings[settings.lang];
  const today = localYmd(now, tz), through = addDays(today, 6);
  const upcomingChange = commuteChanges.notices.some(notice =>
    (notice.kind === 'timetable' || notice.kind === 'stops') && notice.date && notice.date >= today && notice.date <= through);
  const hasUpcomingChange = screen.name === 'home' && upcomingChange;

  // Offer a lock saved before the app was closed; keep the current lock saved on this phone as it changes.
  // An offer left on screen expires like a saved lock does (and is cleared from the phone then); `now` follows both the
  // clock and its corrections.
  const recheckSaved = () => {
    const saved = loadLock<Leg>(store, ds, now);
    setResumable(saved);
    return saved;
  };
  useEffect(() => { if (resumable && !activeLock) recheckSaved(); }, [now]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (activeLock) saveLock(store, ds, activeLock.session.phase === 'following' ? undefined : activeLock, now);
  }, [activeLock]); // eslint-disable-line react-hooks/exhaustive-deps
  const following = activeLock?.session.phase === 'following';
  const chaseOnScreen = screen.name === 'locked-trip' && screen.sessionId === activeLock?.session.id;
  const followOnScreen = following && chaseOnScreen;
  const departureScreen = screen.name === 'departure' ? screen
    : screen.name === 'locked-trip' && !followOnScreen ? (chaseOnScreen ? activeLock : screen) : undefined;
  const lockOnScreen = !following && !!departureScreen && activeLock?.dep.tripInstanceId === departureScreen.dep.tripInstanceId
    && activeLock.dep.stopIndex === departureScreen.dep.stopIndex;
  const lockEvent = (event: BusSessionEvent) => setActiveLock((current) => {
    if (!current) return current;
    const session = reduceBusSession(current.session, event);
    return session === current.session ? current : { ...current, session };
  });
  // Saved in the corrected clock, so read in it too (0 correction when the clock is pinned).
  const [lastArrival, setLastArrival] = useState(() => ds.meta.demo ? undefined : readLastArrival(store, Date.now() + serverOffset()));
  // A lock tapped before the first live answer showed the phone was fast must not wait for the phone to catch up.
  useEffect(() => ds.meta.demo ? undefined : onServerClockChange(() => setActiveLock(current => {
    if (!current) return current;
    const session = clampFutureStamps(current.session, Date.now() + serverOffset());
    return session === current.session ? current : { ...current, session };
  })), [ds]);
  const savedArrival = useRef('');
  // Runs after the complete feed packet (including cancellations/skips) has updated the session.
  useEffect(() => {
    setActiveLock(current => {
      if (!current || ds.meta.demo) return current;
      let { session } = current;
      const index = dropIndex(ds, current.dep.pattern, current.leg.toStopId, current.dep.stopIndex + 1);
      const value = lockedRideGpsPass(ds, session, index);
      if (value) session = reduceBusSession(session, { type: 'gps_pass', value });
      if (session.phase !== 'following') {
        const arrival = observedDestinationArrival(ds, session, index, lockNow) ?? gpsDestinationArrival(ds, session, index, lockNow);
        if (arrival) session = reduceBusSession(session, { type: 'destination_arrival', arrival, now: lockNow });
      }
      return session === current.session ? current : { ...current, session };
    });
  }, [activeLock?.session, lockNow, ds]);
  useEffect(() => {
    const value = activeLock?.session.destinationArrival;
    if (!value || ds.meta.demo) return;
    const key = `${value.tripInstanceId}/${value.stopId}/${value.at}`;
    if (savedArrival.current === key) return;
    savedArrival.current = key; if (saveLastArrival(store, value, Date.now() + serverOffset())) setLastArrival(value);
  }, [activeLock?.session.destinationArrival, ds.meta.demo]);
  const liveBus = useLiveBus(ds, activeLock?.session, LIVE_API, lockNow, lockEvent);
  // Locked-phone stop alerts (#176 step C): the server ride follows this lock and ends with it.
  useLockedRideAlerts({ api: LIVE_API, demo: !!ds.meta.demo, realtime: liveMode && ds.meta.realtime?.provider === 'njt-bus-g2', lang: settings.lang,
    session: activeLock?.session, alightIndex: activeLock ? dropIndex(ds, activeLock.dep.pattern, activeLock.leg.toStopId, activeLock.dep.stopIndex + 1) : -1,
    heldSessionId: resumable?.session.id });
  useEffect(() => {
    setActiveLock((current) => {
      if (!current) return current;
      const session = reduceBusSession(current.session, { type: 'tick', now: lockNow });
      return session === current.session ? current : { ...current, session };
    });
  }, [lockNow]);

  // The rider's own reports, kept on this phone across rides (issue #57); never for the demo.
  const [pastReports, setPastReports] = useState<PastReport[]>(() => pruneHistory(store, Date.now(), savedSessions(rawStore)));
  useEffect(() => {
    if (!activeLock || ds.meta.demo) return;
    setPastReports((h) => { const next = recordSession(store, ds, activeLock.session, lockNow); return sameHistory(next, h) ? h : next; });
  }, [activeLock?.session.reports]); // eslint-disable-line react-hooks/exhaustive-deps
  // A trip the phone could not save looks saved until the next open, so say so; and ask the browser not to
  // clear Dale's saved trips when the phone runs low on space.
  const [saveFailed, setSaveFailed] = useState(false), saveRefused = useSaveRefused();
  useEffect(() => {
    const ok = saveFavorites(store, favorites);
    setSaveFailed(!ok && favorites.length > 0);
    if (ok && favorites.length) keepSavedData();
  }, [favorites]);
  // A followed bus is never interrupted by an app update or a schedule reload.
  const locked = !!activeLock;
  useEffect(() => (locked ? holdUpdates() : undefined), [locked]);


  // Never show a stop's internal code: a stop this dataset doesn't have reads as "a stop not in this schedule".
  const stopName = (id: string) => displayStopName(ds.stops.find(s => s.id === id), t);
  const hasPabt = (id: string) => ds.stops.some(s => s.id === id && s.terminal === 'PABT');
  const hasGateDepartures = (leg: Leg | undefined) => !!leg && hasPabt(leg.fromStopId) && nextDepartures(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds }, now, 1).length > 0;
  const watchedBus = watchedGateBus(ds, LIVE_API, activeLock, now);
  const screenGateDemand = useMemo(() => screen.name === 'home' ? favorites.some(f => hasGateDepartures(legFor(ds, f, homeReversedIds.has(f.id))))
    : screen.name === 'departure' || screen.name === 'boarding' ? hasPabt(screen.dep.pattern.stopIds[screen.dep.stopIndex]!)
      : screen.name === 'rescue' ? hasPabt(screen.fromStopId) : false, [screen, favorites, homeReversedIds, ds, now]);
  const liveGates = useLiveGates(ds, LIVE_API, !!watchedBus || screenGateDemand), liveGatePostings = liveGates.postings;
  const watchedGate = watchedBus && departureGate(ds, watchedBus.dep, liveGatePostings);
  const postedGate = watchedGate?.status === 'posted' ? watchedGate : undefined;
  const gatesKnown = !!watchedBus && followedGateKnown(ds, watchedBus.dep, now, liveGates, !!postedGate);
  const gateAlert = useGateAlert(watchedBus, gatesKnown, watchedGate);
  const openEarlier: Ctx['openEarlier'] = (selection, button) => {
    justLeftFocus.current = { screen, index: Array.from(document.querySelectorAll('.just-left, .just-left-all')).indexOf(button) };
    setScreen({ name: 'earlier', selection });
  };
  // startFollowing is declared below; the arrow only runs on a click, after it exists.
  const ctx: Ctx = { ds, tz, now, t, lang: settings.lang, stopName, fromCache, scheduleCheck, savedAt, gates: liveGatePostings, openEarlier,
    chaseEarlier: activeLock ? undefined : (dep, bus, selection) => startFollowing(dep, bus, selection) };

  const unlock = () => {
    setActiveLock(undefined);
    if (!ds.meta.demo) forgetLock(store);
    setDemoAdvanceMs(0);
  };
  const startFollowing = (dep: Departure, bus: EarlierBus, selection: EarlierSelection) => {
    if (activeLock) return;
    const fromStopId = dep.pattern.stopIds[dep.stopIndex]!;
    const toStopId = selection.toStop ?? dep.pattern.stopIds[dep.pattern.stopIds.length - 1]!;
    const session = createBusSession({ ...dep, stopIndex: null }, lockNow, undefined, ds);
    setResumable(undefined);
    const leg = { fromStopId, toStopId, routeIds: [dep.route.id] };
    setActiveLock({ dep, leg, session, origin: { index: dep.stopIndex, bus } });
    setScreen({ name: 'locked-trip', sessionId: session.id, dep, leg });
  };
  const chooseStop = (dep: Departure) => {
    if (!activeLock) return;
    // Waiting at or past the rider's destination is refused, never turned into a ride to the last stop (Greptile, #348).
    if (alightableIndex(ds, dep.pattern, activeLock.leg.toStopId, dep.stopIndex + 1) <= dep.stopIndex) return;
    const id = activeLock.session.id;
    setActiveLock(current => {
      if (current?.session.id !== id) return current;
      const { toStopId, routeIds } = current.leg;
      const destination = alightableIndex(ds, dep.pattern, toStopId, dep.stopIndex + 1);
      if (destination <= dep.stopIndex) return current;
      const session = reduceBusSession(current.session, { type: 'choose_stop', departure: dep, now: lockNow,
        terminalIndices: terminalIndicesFor(ds, dep.pattern.stopIds, dep.stopIndex) });
      if (session === current.session) return current;
      const leg = { fromStopId: dep.pattern.stopIds[dep.stopIndex]!, toStopId: dep.pattern.stopIds[destination]!, routeIds };
      // A previous destination result is still on the phone, but must not read as arrival at the new destination.
      const nextSession = session.destinationArrival && session.destinationArrival.stopIndex !== destination
        ? { ...session, destinationArrival: undefined } : session;
      return { ...current, dep, leg, session: nextSession };
    });
    if (!chaseOnScreen) updateTop({ name: 'locked-trip', sessionId: id, dep: activeLock.dep, leg: activeLock.leg });
  };
  const justFollow = () => {
    if (!activeLock) return;
    lockEvent({ type: 'follow', now: lockNow });
    if (!chaseOnScreen) updateTop({ name: 'locked-trip', sessionId: activeLock.session.id, dep: activeLock.dep, leg: activeLock.leg });
  };
  const followProps = activeLock && { ds, dep: activeLock.dep, session: activeLock.session, origin: activeLock.origin,
    lang: settings.lang, now: lockNow, live: liveBus, toStopId: activeLock.leg.toStopId, onChooseStop: chooseStop, onDrive };

  // With no saved trip, Find a stop is the way to start, so it keeps its words there.
  const toolbar = <div className={`home-toolbar${!stormApi ? '' : favorites.length ? ' four-tabs' : ' four-tabs-words'}`}><TravelModeSelector
    mode={screen.name === 'penn' ? 'train' : screen.name === 'car' || screen.name === 'charge' ? screen.name : 'bus'} t={t} live={!!stormApi} onChange={(mode) => {
      if (mode === 'train') { journey.selectMode('train'); setScreen({ name: 'penn', railOnly: true }); }
      else if (mode === 'car' || mode === 'charge') setScreen({ name: mode });
      else if (mode === 'map') setScreen({ name: 'live-map' });
      else if (screen.name !== 'home') setScreen({ name: 'home' });
    }} />{screen.name !== 'charge' && <button className="find-stop" onClick={() => setScreen({ name: 'search' })}>
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5" /></svg>
      <span className="find-stop-words"><ButtonLabel translate={other => other.findStop}>{t.findStop}</ButtonLabel></span></button>}</div>;

  return (
    <BilingualButtons enabled={settings.bilingualButtons} lang={settings.lang}><div className={`app${settings.bilingualButtons ? ' bilingual-buttons' : ''}${screen.name === 'live-map' ? ' app-live-map' : ''}`}>
      <SkinBackdrop skin={settings.skin} />
      <GateAlertBanner alert={gateAlert.banner} dep={watchedBus?.dep} posted={postedGate} dismiss={gateAlert.dismiss}
        t={t} tz={tz} lang={settings.lang} />
      <AppHeader rail={screen.name === 'penn'}>
        {screen.name !== 'home' && screen.name !== 'penn' && screen.name !== 'live-map' && <button className="icon-btn" data-back onClick={back} aria-label={t.back}>‹</button>}
        {/* #113: the Dale wordmark stays visible on every screen, beside Back where there is one. */}
        <span className="wordmark" role="img" aria-label="Dale!">DALE<span className="bang" aria-hidden="true">!</span></span>
        {/* The live map has the wordmark in its very corner, so Back comes after it (D140). */}
        {screen.name === 'live-map' && <button className="icon-btn" data-back onClick={back} aria-label={t.back}>‹</button>}
        {/* Owner request 2026-11-11: the slogan fills the space beside the wordmark; the build stamp stays up top, small. */}
        <span className="top-version" title={versionLine(t, settings.lang, tz)}><span className="top-slogan">{openingSloganIndex === 0 ? t.appTagline : t.slogans.candidates[openingSloganIndex - 1] ?? t.appTagline}</span><span className="top-stamp"><span className="sr-only">{t.versionLabel} </span>{versionParts(tz).map((part, i) => <Fragment key={i}>{i > 0 && ' '}<span className="nowrap">{i ? `· ${part}` : part}</span></Fragment>)}</span></span>
        {/* Trailing controls wrap as one group, so settings never ends up alone on a row. */}
        <span className="top-actions">
          {screen.name === 'penn' ? (
            <button className="icon-btn" data-back onClick={back} aria-label={t.back}>‹</button>
          ) : null}
          {/* The Household version pill, on every screen (Jeff, Dec 5 and Dec 17, 2026: version plus YYMMDD HHMM build time top right of every app); the other styles show the build stamp. */}
          <BetaPill parts={versionParts(tz)} title={versionLine(t, settings.lang, tz)} />
        </span>
      </AppHeader>
      {SIM_GPS && <div className="sim-gps" role="note" aria-label={t.gpsSimulated}><GpsSign /> <span aria-hidden="true">{t.gpsSimulated.split(" ")[1]}</span></div>}
      {ds.meta.demo && <div className="demo-banner" role="note">{t.demoBanner}{demoInAddress() && <> <a className="link demo-leave" href={leaveDemoHref()}>{t.leaveDemo}</a></>}</div>}
      <FeedStatus ctx={ctx} />
      {ds.meta.transcribed && isNjtHoliday(localYmd(now, tz)) && <p className="status-line" data-level="warn" role="note">{t.holidayToday}</p>}
      <main className={screen.name === 'live-map' ? 'live-map-main' : undefined}><OpenLiveMap value={LIVE_API ? () => setScreen({ name: 'live-map' }) : undefined}>
        {(screen.name === 'home' || screen.name === 'car' || screen.name === 'charge' || (screen.name === 'penn' && screen.railOnly)) && toolbar}
        {(screen.name === 'stats' || screen.name === 'recorded' || screen.name === 'data' || screen.name === 'storm') && LIVE_API && <DataTabs t={t} storm={!!stormApi} active={screen.name} onPick={name => updateTop({ name })} />}
        {resumable && !activeLock && <aside className="lock-return" role="note">
          <p>{t.busLock.resumePrompt(formatTime12(resumable.dep.departs, tz, settings.lang), routeLabel(resumable.dep.route.shortName, t.gateTurnpikeExpress), stopName(resumable.dep.pattern.stopIds[resumable.dep.stopIndex]!))}</p>
          <div className="row-between">
            <button className="primary" onClick={() => {
              // Read again at the tap: the clock may have been corrected since the offer appeared (Codex review of #455).
              const saved = recheckSaved();
              if (saved?.session.id !== resumable.session.id) return;
              setActiveLock({ dep: saved.dep, leg: saved.leg, session: saved.session }); setScreen({ name: 'departure', dep: saved.dep, leg: saved.leg }); setResumable(undefined);
            }}>{t.busLock.resumeYes}</button>
            <button onClick={() => { forgetLock(store); setResumable(undefined); }}>{t.busLock.resumeNo}</button>
          </div>
        </aside>}
        {activeLock && !lockOnScreen && !followOnScreen && <aside className="lock-return">
          <button className="primary wide" onClick={() => setScreen(following
            ? { name: 'locked-trip', sessionId: activeLock.session.id, dep: activeLock.dep, leg: activeLock.leg } : { name: 'departure', dep: activeLock.dep, leg: activeLock.leg })}>
            {following ? t.earlierBuses.viewBus : `${t.busLock.resume} · ${routeLabel(activeLock.dep.route.shortName, t.gateTurnpikeExpress)} · ${formatTime12(activeLock.dep.departs, tz, settings.lang)}`}
          </button>
        </aside>}
        {liveBus && activeLock && lockOnScreen && <LiveBusStatus ds={ds} state={liveBus.state} hasStopChanges={!!activeLock.session.stopChanges?.indices.length} skippedKnown={activeLock.session.stopChanges?.indices.includes(activeLock.dep.stopIndex)} lockStatus={activeLock.session.lock.status} lockVehicleId={activeLock.session.lock.vehicleId} lastObservedAt={activeLock.session.lock.last?.observedAt} snapshot={liveBus.snapshot} dep={activeLock.dep} now={lockNow} t={t} lang={settings.lang} tz={tz} />}
        {screen.name === 'penn' && <PennGuide t={t} demo={ds.meta.demo} model={journey} railOnly={screen.railOnly} api={LIVE_API} lang={settings.lang} now={now} />}
        {screen.name === 'home' && saveFailed && <p className="status-line" data-level="warn" role="status">{t.saveFailed}</p>}
        {saveRefused && !(screen.name === 'home' && saveFailed) && screen.name !== 'live-map' && <p className="status-line" data-level="warn" role="status">{t.changesNotKept}</p>}
        {screen.name === 'home' && (
          <Home ctx={ctx} favorites={favorites} count={settings.count} setFavorites={setFavorites} reversedIds={homeReversedIds} toggleReversed={toggleReversed} homebound={homebound !== undefined}
            printedCommutes={moveDone ? [] : printedCommutes} onFind={() => setScreen({ name: 'search' })} onMoveDone={finishMove}
            onGuide={() => setScreen({ name: 'guide' })}
            onChoose={(favoriteId, reversed, end, level) => { pickerFocus.current = { favoriteId, end, level }; setScreen({ name: 'commute', favoriteId, reversed, end, level }); }}
            onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })}
            onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })}
            onLocation={hasStopLocations(ds) ? () => setScreen({ name: 'search', nearMe: true }) : undefined}
            onRescue={(leg, label, usualRouteId) => {
              const rescue: RescueScreen = { name: 'rescue', fromStopId: leg.fromStopId, homeStopId: leg.toStopId, label, ...(usualRouteId ? { usualRouteId } : {}) };
              setScreen(NY_NOW && hasStopLocations(ds) && isNyTerminal(ds.stops.find(s => s.id === leg.toStopId)?.terminal) ? { name: 'ny-now', rescue } : rescue);
            }} />
        )}
        {hasUpcomingChange && <button type="button" className="tab-row" onClick={() => openTab('schedules')}>
          <span>{t.commuteChanges.briefing.heading}</span><ArrowRight />
        </button>}
        {/* A saved trip whose stops or direction no longer match the schedule (for example a missing return) still
            asks for a fix right here, so flipping a trip never leaves the rider with nothing to tap. */}
        {screen.name === 'home' && favorites.filter(f => {
          const leg = favoriteLeg(ds, f, homeReversedIds.has(f.id));
          return !leg || !briefingSelectionKnown(ds, { ...leg, routeIds: f.routeIds });
        }).map(f => <article className="card briefing-commute" key={`fix-${f.id}`}>
          <p>{t.commuteChanges.briefing.missing}</p>
          <button type="button" onClick={() => setScreen({ name: 'commute', favoriteId: f.id, reversed: homeReversedIds.has(f.id), end: 'from', level: 'stop' })}>{t.commuteChanges.briefing.reselect}</button>
        </article>)}
        {screen.name === 'home' && lastArrival && <details className="card last-arrival">
          <summary>{t.arrival.last}</summary><ArrivalResult value={lastArrival} ds={ds} t={t} lang={settings.lang} tz={tz} />
          <button type="button" onClick={() => { saveLastArrival(store, undefined, Date.now() + serverOffset(), lastArrival); setLastArrival(undefined); }}>{t.arrival.dismiss}</button>
        </details>}
        {screen.name === 'search' && <>
          {!screen.nearMe && favorites[0] && <RoutesStop ctx={ctx} fav={favorites[0]} reversed={reversedIds.has(favorites[0].id)} count={settings.count} onReverse={() => toggleReversed(favorites[0]!.id)}
            onChangeStop={() => { const f = favorites[0]!; const reversed = reversedIds.has(f.id); pickerFocus.current = { favoriteId: f.id, end: 'from', level: 'stop' }; setScreen({ name: 'commute', favoriteId: f.id, reversed, end: 'from', level: 'stop' }); }}
            onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })} onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })} />}
          <Search ctx={ctx} nearMe={screen.nearMe} onSave={(f) => { setFavorites((l) => addFavorite(l, f)); setScreen({ name: 'home' }); }} />
        </>}
        {screen.name === 'schedules' && (() => {
          const changes = <CommuteChanges {...commuteChanges} favorites={favorites} t={t} lang={settings.lang} tz={tz}
            ds={ds} now={now} reversedIds={reversedIds} checkedAt={checkedAt} fromCache={fromCache} savedAt={savedAt}
            onTimetable={selection => setScreen({ name: 'timetable', leg: selection, title: `${stopName(selection.fromStopId)} → ${stopName(selection.toStopId)}`, date: selection.date })}
            onReselect={(favorite, reversed) => setScreen({ name: 'commute', favoriteId: favorite.id, reversed, end: 'from', level: 'stop' })} />;
          // D105: the schedules come first; a coming change (the Dashboard links here for it) goes on top.
          const schedules = <SchedulesScreen ctx={ctx} favorites={favorites} onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })}
            onTrain={() => { journey.selectMode('train'); setScreen({ name: 'penn', railOnly: true }); }} onFind={() => setScreen({ name: 'search' })} />;
          return upcomingChange ? <>{changes}{schedules}</> : <>{schedules}{changes}</>;
        })()}
        {screen.name === 'gates' && <GatesScreen ctx={ctx} favorites={favorites} onGuide={() => setScreen({ name: 'guide' })} />}
        {screen.name === 'commute' && (() => {
          const favorite = favorites.find(f => f.id === screen.favoriteId);
          return favorite ? <FavoriteCommutePicker ds={ds} t={t} lang={settings.lang} favorite={favorite} reversed={screen.reversed} end={screen.end} level={screen.level} onCancel={back}
            onSaved={(updated, reversed) => {
              setFavorites(list => list.map(f => f.id === favorite.id ? updated : f));
              setReversedIds(ids => { const next = new Set(ids); if (reversed) next.add(favorite.id); else next.delete(favorite.id); return next; });
              setScreen({ name: 'home' });
            }} /> : <p className="warn">{t.noReturnStop}</p>;
        })()}
        {screen.name === 'timetable' && (
          <Timetable ctx={ctx} leg={screen.leg} title={screen.title} date={screen.date} onDate={(date) => updateTop({ ...screen, date })}
            onDeparture={(dep) => setScreen({ name: 'departure', dep, leg: screen.leg })} />
        )}
        {screen.name === 'earlier' && <EarlierBusList {...screen.selection} ds={ds} lang={settings.lang} now={now} api={LIVE_API}
          session={activeLock?.session} onUnlock={unlock} onSelect={(dep, bus) => startFollowing(dep, bus, screen.selection)} />}
        {followOnScreen && followProps && <FollowBus {...followProps} onEvent={lockEvent} onUnlock={() => { unlock(); back(); }} />}
        {departureScreen && (
          <DepartureDetail key={`${departureScreen.dep.tripInstanceId}/${departureScreen.dep.stopIndex}`} ctx={ctx} dep={departureScreen.dep} leg={departureScreen.leg} pastReports={pastReports}
            busSession={lockOnScreen ? activeLock?.session : undefined} lockedLive={lockOnScreen ? liveBus : undefined} anotherLock={!!activeLock && !lockOnScreen}
            followedGate={lockOnScreen && watchedBus ? <FollowedGateLine t={t} posted={postedGate} known={gatesKnown} slow={gateAlert.slow}
              last={gateAlert.lastGate} changedFrom={gateAlert.changedFrom}
              fallback={watchedGate?.status === 'usual' || watchedGate?.status === 'published' ? gateLine(t, watchedGate) : undefined} /> : undefined}
            followControls={lockOnScreen && followProps && ['waiting', 'passed'].includes(followProps.session.phase) ? <>
              {followProps.session.phase === 'passed' && <FollowStops {...followProps} />}
              <button type="button" className="chase-follow" onClick={justFollow}><ButtonLabel translate={other => other.earlierBuses.justFollow}>{t.earlierBuses.justFollow}</ButtonLabel></button>
            </> : undefined}
            lockNow={lockNow} keepAwake={keepAwake} onKeepAwake={setKeepAwake} onLockEvent={lockEvent}
            onAdvanceDemo={(minutes) => { if (ds.meta.demo) setDemoAdvanceMs((value) => value + minutes * 60_000); }}
            onLock={() => { if (!activeLock) { setResumable(undefined); setActiveLock({ dep: departureScreen.dep, leg: departureScreen.leg, session: createBusSession(departureScreen.dep, lockNow, undefined, ds) }); } }}
            onReturn={(dep, leg) => setScreen({ name: 'departure', dep, leg })}
            onBoarding={() => setScreen({ name: 'boarding', dep: departureScreen.dep, leg: departureScreen.leg })}
            onOpenBackup={(o) => setScreen({ name: 'departure', dep: o.dep, leg: { fromStopId: o.boardStopId, toStopId: o.alightStopId, routeIds: [] } })}
            onRescue={() => setScreen({ name: 'rescue', fromStopId: departureScreen.leg.fromStopId, homeStopId: departureScreen.leg.toStopId, usualRouteId: departureScreen.dep.route.id,
              label: ds.stops.find((s) => s.id === departureScreen.leg.toStopId)?.terminal ? 'other' : 'home' })}
            onUnlock={() => {
              unlock();
              if (chaseOnScreen) updateTop({ name: 'departure', dep: departureScreen.dep, leg: departureScreen.leg });
            }} />
        )}
        {screen.name === 'settings' && <SettingsScreen t={t} settings={settings} setSettings={setSettings} onGuide={() => setScreen({ name: 'guide' })}
          onAbout={() => setScreen({ name: 'about' })} />}
        {screen.name === 'live-map' && LIVE_API && <LazyScreen t={t}><LiveMap ds={ds} api={LIVE_API} lang={settings.lang} now={now} /></LazyScreen>}
        {screen.name === 'about' && <AboutSources ds={ds} t={t} lang={settings.lang} tz={tz} now={now}
          historyCount={pastReports.length} onClearHistory={() => { const ok = clearHistory(store, [...savedSessions(rawStore), ...(activeLock ? [activeLock.session] : [])], Date.now() + serverOffset()); if (ok) setPastReports([]); return ok; }} />}
        {(screen.name === 'data' || screen.name === 'data-feed') && <LazyScreen t={t}>
          <SavedData api={LIVE_API} lang={settings.lang} name={screen.name === 'data-feed' ? screen.source : undefined}
            now={now} onOpen={source => setScreen({ name: 'data-feed', source })} />
        </LazyScreen>}
        {screen.name === 'recorded' && LIVE_API && <section className="card"><h1>{t.dash.dataTabs.recordedTitle}</h1><LazyScreen t={t}><DataUsage api={LIVE_API} lang={settings.lang} tz={tz} /></LazyScreen></section>}
        {screen.name === 'stats' && LIVE_API && <section className="card"><LazyScreen t={t}><Stats page api={LIVE_API} lang={settings.lang} now={now} /></LazyScreen></section>}
        {screen.name === 'car' && stormApi && <LazyScreen t={t}><CarTab api={stormApi} lang={settings.lang} now={now} direction={carDirection} onDirection={setCarDirection} /></LazyScreen>}
        {screen.name === 'charge' && stormApi && <LazyScreen t={t}><ChargeTab api={stormApi} lang={settings.lang} now={now} /></LazyScreen>}
        {screen.name === 'storm' && stormApi && <LazyScreen t={t}><StormCenter api={stormApi} lang={settings.lang} now={now} /></LazyScreen>}
        {screen.name === 'guide' && <RiderGuide t={t} />}
        {screen.name === 'boarding' && (
          <BoardingCheck ds={ds} dep={screen.dep} toStopId={screen.leg.toStopId} t={t} lang={settings.lang}
            gate={(() => { const g = departureGate(ds, screen.dep, ctx.gates); return g && gateLine(t, g); })()} />
        )}
        {NY_NOW && screen.name === 'ny-now' && <NyNow ds={ds} t={t} lang={settings.lang} now={now} api={LIVE_API} store={store}
          onOtherBuses={() => setScreen(screen.rescue)}
          badge={routeId => <RouteBadge ds={ds} routeId={routeId} />} />}
        {screen.name === 'rescue' && (
          <Rescue ds={ds} t={t} lang={settings.lang} now={now} fromStopId={screen.fromStopId} homeStopId={screen.homeStopId} usualRouteId={screen.usualRouteId} label={screen.label}
            gateText={(o) => { const g = departureGate(ds, o.dep, ctx.gates); return g && gateLine(t, g); }}
            badge={(routeId) => <RouteBadge ds={ds} routeId={routeId} />} onPenn={activeLock && (() => setScreen({ name: 'penn' }))}
            onOpen={(o) => setScreen({ name: 'departure', dep: o.dep, leg: { fromStopId: o.boardStopId, toStopId: o.alightStopId, routeIds: [] } })} />
        )}
      </OpenLiveMap></main>
      {screen.name !== 'about' && screen.name !== 'live-map' && activeTab !== 'household' && <SourceFooter t={t} demo={ds.meta.demo} onAbout={() => setScreen({ name: 'about' })}
        note={screen.name === 'storm' ? stormStrings[settings.lang].footer : screen.name === 'car' ? carStrings[settings.lang].footer : screen.name === 'charge' ? t.footerCharge : undefined} />}
      <TabBar t={t} stats={!!LIVE_API} active={activeTab} onTab={openTab} />
    </div></BilingualButtons>
  );
}

/** YYYYMMDD as month/day/year in English and day/month/year in Spanish, as each reader expects. */
const fmtYmd = (d: string, lang: Lang) =>
  lang === 'es' ? `${+d.slice(6, 8)}/${+d.slice(4, 6)}/${d.slice(0, 4)}` : `${+d.slice(4, 6)}/${+d.slice(6, 8)}/${d.slice(0, 4)}`;

/** Cents as dollars; a range when the zone count is uncertain. Same format in both languages. */
const money = (c: { min: number; max: number }) => {
  const d = (n: number) => `$${(n / 100).toFixed(2)}`;
  return c.min === c.max ? d(c.min) : `${d(c.min)}–${d(c.max)}`;
};

interface Ctx { gates: GatePosting[]; ds: Dataset; tz: string; now: number; t: Strings; lang: Lang; stopName: (id: string) => string; fromCache?: boolean | undefined; scheduleCheck?: ScheduleCheck; savedAt?: number | undefined; openEarlier: (selection: EarlierSelection, button: HTMLButtonElement) => void;
  chaseEarlier?: ((dep: Departure, bus: EarlierBus, selection: EarlierSelection) => void) | undefined }

/** Offline state and schedule validity, so a stale or expired feed is never mistaken for "no buses". */
function FeedStatus({ ctx }: { ctx: Ctx }) {
  const { ds, t, now, tz, lang, fromCache, scheduleCheck, savedAt } = ctx;
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    addEventListener('online', up);
    addEventListener('offline', down);
    return () => { removeEventListener('online', up); removeEventListener('offline', down); };
  }, []);
  const validThrough = Object.values(ds.calendars).reduce((m, c) => [c.end, ...c.added].reduce((a, b) => (b > a ? b : a), m), '00000000');
  const expired = localYmd(now, tz) > validThrough;
  const built = Date.parse(ds.meta.builtAt);
  if (!Object.keys(ds.calendars).length) return null;
  if (expired) return <p className="status-line" data-level="warn" role="alert">{t.feedExpired(fmtYmd(validThrough, lang))}</p>;
  if (!online) return <p className="status-line" data-level="warn" role="status">{t.offline(fmtYmd(Number.isNaN(built) ? validThrough : localYmd(built, tz), lang))}</p>;
  // Online as far as the browser knows, but the service worker gave up on a slow or failed network and used its saved copy.
  if (scheduleCheck === 'newer') return <p className="status-line" data-level="warn" role="status">{t.newerSchedule}</p>;
  // The network is fine: what is missing is room, or permission, to save on this phone.
  if (scheduleCheck === 'unsaved') return <p className="status-line" data-level="warn" role="status">{!fromCache ? t.scheduleNotKept
    : savedAt !== undefined ? t.newerNotKept(fmtYmd(localYmd(savedAt, tz), lang)) : t.newerNotKeptUnknown}</p>;
  if (fromCache && scheduleCheck !== 'asking') {
    const line = savedAt !== undefined ? t.savedCopy(fmtYmd(localYmd(savedAt, tz), lang), formatTime12(savedAt, tz, lang)) : t.savedCopyUnknown;
    return <p className="status-line" data-level="warn" role="status">{line}</p>;
  }
  return null;
}

function RouteBadge({ ds, routeId }: { ds: Dataset; routeId: string }) {
  const r = ds.routes.find((x) => x.id === routeId);
  return <span className="route-badge" data-express={r?.shortName.endsWith('T') ? 'true' : undefined}>{r ? routeNumber(r.shortName) : '?'}</span>;
}

function minutesUntil(now: number, at: number) { return Math.floor((at - now) / 60_000); }

/** "7:20 AM", or "~7:20 AM" when the time is Dale's estimate rather than one NJ Transit published; screen readers hear "estimated" instead of the "~". */
function TimeText({ ctx, at, estimated }: { ctx: Ctx; at: number; estimated: boolean }) {
  const s = formatTime12(at, ctx.tz, ctx.lang);
  if (!estimated) return <>{s}</>;
  return <><span aria-hidden="true">~</span>{s}<span className="sr-only">, {ctx.t.estimatedWord}</span></>;
}

function DepartureClock({ ctx, at, estimated }: { ctx: Ctx; at: number; estimated: boolean }) {
  const day = localYmd(at, ctx.tz);
  return <><TimeText ctx={ctx} at={at} estimated={estimated} />
    {day !== localYmd(ctx.now, ctx.tz) && <span className="dep-date">{fmtYmd(day, ctx.lang)}</span>}</>;
}

/** True when the rider asked for the demo in the address (not when it is shown because no schedule is published). */
/** ?simgps in the address: a test switch that shows the GPS sign on every board, always labeled simulated. */
const SIM_GPS = typeof location !== 'undefined' && new URLSearchParams(location.search).has('simgps');
const demoInAddress = () => location.search.slice(1).split('&').some((p) => p === 'demo' || p.startsWith('demo='));

/** The same address without `?demo`, so the rider gets the real schedule back. */
function leaveDemoHref(): string {
  // Only the `demo` part goes; the rest of the address stays as typed.
  const rest = location.search.slice(1).split('&').filter((p) => p && p !== 'demo' && !p.startsWith('demo=')).join('&');
  return location.pathname + (rest ? `?${rest}` : '') + location.hash;
}

/** "Dale 0.2.0 (abc1234) · updated 11/4/2026, 3:42 PM": which build this is and when it was made, in New York time. */
/** "v0.3.157 · 11/5 7:42 AM": the short form for the top bar, so the rider always sees which Dale they have. */
function versionLine(t: Strings, lang: Lang, tz: string): string {
  const built = Date.parse(__DALE_BUILT_AT__);
  const when = Number.isFinite(built) ? `${fmtYmd(localYmd(built, tz), lang)}, ${formatTime12(built, tz, lang)}` : '?';
  return t.version(__DALE_VERSION__, __DALE_COMMIT__, when);
}

/** NJ Transit developer terms: the data came from NJ Transit via Dale's own server and may not be real time. The demo is not NJ Transit data. */
function dataNotice(ds: Dataset, t: Strings): string {
  return ds.meta.demo || ds.meta.transcribed ? t.notRealTime : `${t.dataObtained} ${t.notRealTime}`;
}

function arrivalAt(ds: Dataset, d: Departure, stopId: string): { at: number; estimated: boolean } | undefined {
  const i = dropIndex(ds, d.pattern, stopId, d.stopIndex + 1);
  const trip = byId(ds).trips.get(d.tripId), at = trip && i > d.stopIndex ? tripArrivalAt(ds, trip, d.serviceDate, i) : undefined;
  return at === undefined ? undefined : { at, estimated: ds.meta.demo || ds.meta.transcribed ? !!trip?.estimated?.includes(i) : false };
}

function legFor(ds: Dataset, f: Favorite, reversedView: boolean): Leg | undefined {
  return favoriteLeg(ds, f, reversedView);
}

// When Dale last heard from NJ Transit. Kept outside the screen, so leaving Home and coming back while checks fail
// still counts from the last answer; a failed check clears the live answer but not this time.
let lastHeardAt: number | undefined;

function useLiveDepartureLookup(ds: Dataset, requests: ReturnType<typeof requestFor>[], now: number) {
  const live = useLiveDepartures(ds, requests, LIVE_API, now);
  // The terminal board is read only while a listed bus starts at Port Authority.
  const { trips, patterns, stops } = byId(ds);
  const fromPabt = requests.some(q => stops.get(patterns.get(trips.get(q.tripId)?.patternId ?? '')?.stopIds[q.stopIndex] ?? '')?.terminal === 'PABT');
  const { board } = usePabtBoard(live && fromPabt ? LIVE_API : undefined);
  const saved = board ? { rows: board.rows, savedAt: boardSavedAt(board.receivedWall, board.ageSeconds, board.receivedOffset, serverOffset()) } : undefined;
  if (live?.batch?.receivedAt !== undefined) lastHeardAt = live.batch.receivedAt;
  const reports = new Map(live?.batch?.items.map(item => [departureKey(item.query), item]));
  const evidence = (d: Departure, toStopId: string): DepartureEvidence | undefined => {
    const own = ownEvidence(d, toStopId);
    noteLive(d, own, now);
    return own && stops.get(d.pattern.stopIds[d.stopIndex]!)?.terminal === 'PABT'
      ? withBoard(own, saved, { sign: d.pattern.headsign, departs: d.departs, stopIndex: d.stopIndex }, now) : own;
  };
  const ownEvidence = (d: Departure, toStopId: string): DepartureEvidence | undefined => {
    if (!live) return undefined;
    // A row past the request cap is never asked about, so it says "not checked", not "checking" (Greptile review of #463).
    const key = departureKey(requestFor(ds, d, toStopId)), asked = live.requested.has(key);
    if (live.state !== 'available') return { kind: live.state === 'unavailable' ? 'unavailable' : asked ? 'checking' : 'limited' };
    return departureEvidence(live.batch, reports.get(key), now, live.carried === true && asked);
  };
  return { live, reports, evidence, heardAt: lastHeardAt };
}

function Home({ ctx, favorites, count, setFavorites, reversedIds, toggleReversed, onGuide, onChoose, onAllDay, onDeparture, onRescue, printedCommutes = [], onFind, onMoveDone, onLocation, homebound }: {
  /** The phone is in New York, so the first trip shows the buses home with no direction buttons (D97). */
  homebound: boolean;
  ctx: Ctx; favorites: Favorite[]; count: number; setFavorites: (fn: (l: Favorite[]) => Favorite[]) => void;
  reversedIds: Set<string>; toggleReversed: (id: string) => void;
  onChoose: (favoriteId: string, reversed: boolean, end: CommutePickEnd, level: 'city' | 'stop') => void;
  onGuide: () => void; onAllDay: (leg: Leg, title: string) => void; onDeparture: (d: Departure, leg: Leg) => void;
  onRescue: (leg: Leg, label: 'home' | 'other', usualRouteId?: string) => void;
  /** Labels of commutes saved with the printed timetable, shown once the official schedule is the source. */
  printedCommutes?: string[]; onFind?: () => void; onMoveDone?: () => void;
  /** "Use my location": opens Find a stop and asks for the position there. Absent when stops have no coordinates. */
  onLocation?: (() => void) | undefined;
}) {
  const { t, ds, now } = ctx;
  const [editing, setEditing] = useState(false);
  const models = useMemo(() => favorites.map(f => {
    const leg = legFor(ds, f, reversedIds.has(f.id));
    if (!leg) return { leg, set: { ahead: [], candidates: [] } };
    const query = { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds };
    return { leg, set: { ...upcomingCandidates(ds, query, now, count), expresses: upcomingExpresses(ds, query, now, f.leave?.[reversedIds.has(f.id) ? 'back' : 'out']?.walkMin) } };
  }), [favorites, reversedIds, ds, now, count]);
  // One browser batch/poll for all cards; the private relay still fetches NJ Transit globally once.
  const requests = upcomingRequests(ds, models, now);
  const { live, reports, evidence, heardAt } = useLiveDepartureLookup(ds, requests, now);
  const distanceFor = useDepartureDistances(ds, LIVE_API, requests, live?.batch, now);
  // The next bus's own GPS for the home map: only the position the live check validated for this exact trip, and only while fresh.
  const gpsFor = (d: Departure, toStopId: string): VehicleObservation | undefined => {
    const item = reports.get(departureKey(requestFor(ds, d, toStopId))), seen = evidence(d, toStopId)?.gpsObservedAt;
    return seen !== undefined && item?.gps?.observedAt === seen ? item.gps : undefined;
  };
  if (!favorites.length && printedCommutes.length && onFind) {
    // Printed and official stops use different IDs, so Dale never maps them silently: the rider picks again.
    return (
      <section className="card hero-empty move-commutes">
        <h1>{t.live.moveTitle}</h1>
        <p>{t.live.moveBody(printedCommutes.length)}</p>
        <ul className="move-list">{printedCommutes.map((label, i) => <li key={i}>{label}</li>)}</ul>
        <p><button className="primary" onClick={onFind}>{t.live.moveFind}</button></p>
        <p><a className="link" href={sourceHref(false)}>{t.live.backup}</a></p>
      </section>
    );
  }
  if (!favorites.length) {
    return (
      <section className="card hero-empty">
        <h1>{t.noFavoritesTitle}</h1>
        <p>{t.noFavoritesBody}</p>
        <p><button className="ghost" onClick={onGuide}>{t.guideOpen}</button></p>
      </section>
    );
  }
  // Keyed by favorite, so a half-typed rename never carries over to a different trip after a reorder.
  const card = (f: Favorite, i: number, dash?: DashboardParts) => <FavoriteCard key={f.id} ctx={ctx} fav={f} count={count} model={models[i]!.set} liveEnabled={!!live} updatedAt={heardAt} evidence={evidence} distance={d => distanceFor(requestFor(ds, d, models[i]!.leg!.toStopId))} editing={editing} rev={reversedIds.has(f.id)} onReverse={() => toggleReversed(f.id)} first={i === 0} last={i === favorites.length - 1}
    onMove={(dlt) => setFavorites((l) => moveFavorite(l, f.id, dlt))}
    onRemove={() => setFavorites((l) => removeFavorite(l, f.id))}
    onRename={(name) => setFavorites((l) => renameFavorite(l, f.id, name))}
    onLeavePlan={(plan) => setFavorites((l) => setLeavePlan(l, f.id, reversedIds.has(f.id) ? 'back' : 'out', plan))}
    onAllDay={onAllDay} onDeparture={onDeparture} onRescue={onRescue} onChoose={(end, level) => onChoose(f.id, reversedIds.has(f.id), end, level)} {...(dash ? { dash } : {})} />;
  return (
    <>
      {printedCommutes.length > 0 && onFind && onMoveDone && <section className="card move-reminder" aria-label={t.live.moveReminder}>
        <p><strong>{t.live.moveReminder}</strong></p>
        <ul className="move-list">{printedCommutes.map((label, i) => <li key={i}>{label}</li>)}</ul>
        <div className="choice-list">
          <button className="chip" onClick={onFind}>{t.live.moveFind}</button>
          <button className="chip" onClick={onMoveDone}>{t.live.moveDone}</button>
        </div>
      </section>}
      {/* The first saved trip is the dashboard from the mock-up (#101); the others keep their cards below it. */}
      <div className="fav-primary">{card(favorites[0]!, 0, { onLocation, gps: gpsFor, onToggleEdit: () => setEditing(e => !e), homebound })}</div>
      {favorites.length > 1 && <>
        <h2 className="dash-other-title">{t.dash.otherTrips}</h2>
        <ol className="fav-list">
          {favorites.slice(1).map((f, j) => <li key={f.id}>{card(f, j + 1)}</li>)}
        </ol>
      </>}
    </>
  );
}

// Only remove the dataset's trailing direction hint, never place names or other parentheses.
const stopPlace = stripStopDirection;

// The printed dataset explicitly uses "Town (landmark) - stop"; other sources keep their full place name.
function commutePlace(stop: Stop | undefined, name: string, printed: boolean, t: Strings, verifiedCities: boolean): { name: string; detail: string } {
  if (isNyTerminal(stop?.terminal)) return { name: t.commuteNewYork, detail: nyTerminalName(stop.terminal, t) };
  const place = stopPlace(name);
  if (verifiedCities && stop?.city) return { name: stop.city, detail: place };
  const split = printed ? place.indexOf(' - ') : -1;
  if (split < 1) return { name: place, detail: '' };
  const town = place.slice(0, split);
  const landmark = /^(.+?)\s+(\([^()]+\))$/.exec(town);
  return { name: landmark?.[1] ?? town, detail: `${landmark ? `${landmark[2]} · ` : ''}${place.slice(split + 3)}` };
}

/** City and stop retain separate sign faces. */
function HighwayPlace({ place, label, end, t, onCity, onStop }: { place: { name: string; detail: string }; label: string; end: 'from' | 'to'; t: Strings; onCity?: () => void; onStop?: () => void }) {
  const city = <><span className="highway-label">{label}</span><strong className="highway-name"><SignText text={place.name} /></strong></>;
  const stop = <span className="commute-stop-name"><SignText text={place.detail} /></span>;
  return <div className="commute-place" data-end={end}>
    {onCity ? <button type="button" className="highway-sign city-control" onClick={onCity}>{city}<span className="sign-change">{t.cityPicker.changeTag}<span className="sr-only"> {t.cityPicker.changeTagFor}</span><span className="sign-change-caret" aria-hidden="true">⌄</span></span></button> : <div className="highway-sign">{city}</div>}
    {place.detail && (onStop ? <button type="button" className="commute-stop stop-control" title={t.cityPicker.stop} onClick={onStop}>{stop}</button> : <p className="commute-stop">{stop}</p>)}
  </div>;
}

/** Saved commute presentation preserves the selected direction, departure and existing trip actions. */
/** What only the first card gets: the near-me shortcut, map GPS and the control for editing saved trips. */
interface DashboardParts { homebound: boolean; onLocation?: (() => void) | undefined; gps: (d: Departure, toStopId: string) => VehicleObservation | undefined; onToggleEdit: () => void }

function boardCountdown(ctx: Ctx, dep: Departure, live: DepartureEvidence | undefined) {
  const { t, now } = ctx;
  const at = live?.boarding?.at ?? dep.departs;
  if (live?.kind === 'cancelled') return { text: t.live.rows.cancelledShort };
  if (live && (at < now || live.kind === 'passed')) return { text: t.live.rows.timePassed };
  const minutes = minutesUntil(now, at);
  if (live?.boarding && minutes <= 0) {
    const status = onTimeState(dep.departs, at);
    if (status.state === 'late' || status.state === 'very-late') return { text: t.onTime.late(status.minutes) };
  }
  const day = farDayLabel(at, now, ctx.tz, ctx.lang);
  if (day) return { text: day };
  return { minutes, text: t.busCountdown(minutes) };
}

/** The LED board's two destination lines, from the trip's own sign text and its last stop; never invented. */
function boardDestination(ds: Dataset, d: Departure, t: Strings): { main: string; sub?: string } {
  const last = ds.stops.find(s => s.id === d.pattern.stopIds[d.pattern.stopIds.length - 1]);
  const terminal = last?.terminal;
  const sign = routeHeadsign(d.pattern.headsign, d.route.shortName, t.gateTurnpikeExpress);
  const prefix = routeNumber(d.route.shortName).toLowerCase() + ' ';
  const head = (sign.toLowerCase().startsWith(prefix) ? sign.slice(prefix.length) : sign).trim();
  const main = head || (isNyTerminal(terminal) ? t.commuteNewYork : stopLabel(displayStopName(last, t, '')).town);
  const sub = [isNyTerminal(terminal) ? nyTerminalName(terminal, t, true) : undefined, /turnpike/i.test(d.route.longName) ? t.dash.turnpike : undefined].filter(Boolean).join(' / ');
  return sub ? { main, sub } : { main };
}

// Printed timetables have no stop locations, so Get me to New York has nothing to search; Rescue stays.
const nyNowLabel = (terminal: string | undefined, t: Strings, located: boolean) =>
  NY_NOW && located && isNyTerminal(terminal) ? t.nyNow.entry : terminal ? t.rescue.otherWays : t.rescue.title;

function FavoriteCard({ ctx, fav, count, model, liveEnabled, updatedAt, evidence, distance, editing, rev, onReverse, first, last, onMove, onRemove, onRename, onLeavePlan, onAllDay, onDeparture, onRescue, onChoose, dash }: {
  ctx: Ctx; fav: Favorite; count: number; model: UpcomingSet; distance: (d: Departure) => ReportedRouteDistance | undefined; liveEnabled: boolean; updatedAt?: number; evidence: (d: Departure, toStopId: string) => DepartureEvidence | undefined; editing: boolean; rev: boolean; onReverse: () => void; first: boolean; last: boolean;
  onMove: (d: -1 | 1) => void; onRemove: () => void; onRename: (s: string) => void; onLeavePlan: (p: LeavePlan | undefined) => void;
  onAllDay: (leg: Leg, title: string) => void; onDeparture: (d: Departure, leg: Leg) => void;
  onRescue: (leg: Leg, label: 'home' | 'other', usualRouteId?: string) => void;
  onChoose: (end: CommutePickEnd, level: 'city' | 'stop') => void;
  dash?: DashboardParts;
}) {
  const { ds, t, now, stopName } = ctx;
  const leg = legFor(ds, fav, rev);
  // More than the shown rows, so leave-by and arrive-by can look past them.
  const option = (d: Departure): LeaveOption => { const arrives = leg && arrivalAt(ds, d, leg.toStopId); return arrives ? { dep: d, arrives } : { dep: d }; };
  const ahead: LeaveOption[] = leg ? model.ahead.map(option) : [];
  // Leave-by counts down to the time each row shows: NJ Transit's own when it gives one (Jan 1, 2027).
  const reachable = leg && liveEnabled ? catchable(ahead, model.candidates.filter(d => !model.ahead.some(a => a.tripInstanceId === d.tripInstanceId)).map(option), d => evidence(d, leg.toStopId)) : ahead;
  const deps = leg && liveEnabled ? selectUpcoming(model, d => evidence(d, leg.toStopId), now, count) : ahead.slice(0, count).map(o => o.dep);
  const rows = deps.map(d => ({ d, arr: leg ? arrivalAt(ds, d, leg.toStopId) : undefined, live: leg ? evidence(d, leg.toStopId) : undefined }));
  const evidencePrefix = useId();
  const editToggle = dash && <button className="ghost" onClick={dash.onToggleEdit}>{editing ? t.done : t.edit}</button>;
  const plan = fav.leave?.[rev ? 'back' : 'out'];
  const expressLive = (d: Departure) => leg && liveEnabled ? evidence(d, leg.toStopId) : undefined;
  const express = leg && nextExpress(model.expresses ?? [], deps, now, plan?.walkMin, expressLive);
  const [planning, setPlanning] = useState(false);
  // Your trip repeats what the top of the Dashboard already says, so it stays folded to one link until asked for
  // (Jeff, Dec 22, 2026). A set Leave-by plan keeps it open, since that advice is not shown anywhere else.
  const [tripOpen, setTripOpen] = useState(false);
  // Keyboard focus follows the fold: opening lands on Close, closing lands back on the link.
  const tripToggled = useRef(false);
  // A Leave-by plan or an open form keeps the block open, and it stays open after the plan is removed, so the
  // keyboard never loses its place; Close shows only when Close can actually fold it.
  useEffect(() => { if (plan || planning || editing) setTripOpen(true); }, [plan, planning, editing]);
  const tripShown = !dash || tripOpen || editing || planning || !!plan;
  // After the form closes, focus returns to the control that opened it.
  const planButton = useRef<HTMLButtonElement>(null);
  const closedForm = useRef(false);
  // An open form belongs to the direction it was opened for: when the direction changes, by the rider or by location (D97),
  // it closes unsaved instead of saving into the other direction's plan.
  useEffect(() => { closedForm.current = false; setPlanning(false); }, [rev]);
  const reverseButton = useRef<HTMLButtonElement>(null);
  const restoreReverseFocus = useRef(false);
  // Changing direction resets the boarding-sign panel and remounts its controls.
  // Restore only the initiating button's focus; do not steal focus from other actions.
  const reverseTrip = () => {
    restoreReverseFocus.current = document.activeElement === reverseButton.current;
    onReverse();
  };
  useEffect(() => {
    if (restoreReverseFocus.current) reverseButton.current?.focus();
    restoreReverseFocus.current = false;
  }, [rev]);

  useEffect(() => { if (!planning && closedForm.current) planButton.current?.focus(); closedForm.current = planning; }, [planning]);
  const soonest = liveEnabled ? undefined : earliestArrival(ahead.slice(0, count), now, plan);
  const anyEstimated = rows.some((r) => r.d.estimated || r.arr?.estimated);
  const title = leg ? `${stopName(leg.fromStopId)} → ${stopName(leg.toStopId)}` : '';
  const customName = !isGeneratedFavoriteLabel(ds, fav);
  const fromId = leg?.fromStopId ?? (rev ? fav.toStopId : fav.fromStopId);
  const from = ds.stops.find((s) => s.id === fromId);
  const to = leg && ds.stops.find((s) => s.id === leg.toStopId);
  const verifiedCities = ds.meta.stopCities?.state === 'verified';
  const origin = commutePlace(from, stopName(fromId), !!ds.meta.transcribed, t, verifiedCities);
  const destination = leg && commutePlace(to, stopName(leg.toStopId), !!ds.meta.transcribed, t, verifiedCities);
  const places = useRef<HTMLDivElement>(null);
  const fullLeg = title || `${stopName(fromId)} → ${stopName(rev ? fav.fromStopId : fav.toStopId)}`;
  // Saved from the real schedule but opened on the demo (or the schedule changed): say which, plainly.
  const missing = !ds.stops.some((s) => s.id === fav.fromStopId) || !ds.stops.some((s) => s.id === fav.toStopId);
  // A saved return pair is kept even when the feed drops one of its stops; say so instead of "no more today".
  const legGone = !!leg && (!ds.stops.some((s) => s.id === leg.fromStopId) || !ds.stops.some((s) => s.id === leg.toStopId));
  // The signs unmount while editing; re-fit the new ones after Done.
  useFitWords(places, `${origin.name}|${destination ? destination.name : ''}`, !editing && !missing && tripShown);
  if (missing && !editing) {
    return (
      <article className="card fav fav-missing" data-favorite-id={fav.id} aria-label={t.savedCommute}>
        <h2>{fav.label}</h2>
        <p className="warn" role="note">{ds.meta.demo ? t.commuteNotInDemo : t.commuteNotInSchedule}</p>
        {editToggle}
        {ds.meta.demo && demoInAddress() && <a className="link" href={leaveDemoHref()}>{t.leaveDemo}</a>}
      </article>
    );
  }
  const arrivalPlace = isNyTerminal(to?.terminal) ? nyTerminalName(to.terminal, t) : displayStopName(to, t);
  const historyApi = ds.meta.realtime?.provider === 'njt-bus-g2' && !ds.meta.demo ? LIVE_API : undefined;
  const departureTimes = ({ d, arr, live }: typeof rows[number]) => (
    <DepartureTimes now={now} gpsShownAt={distance(d)?.observedAt} evidence={live ?? { kind: 'unavailable' }} boarding={d.departs} boardingEstimated={d.estimated} arrival={arr} destination={arrivalPlace} t={t}
      usual={historyApi && <UsualRange ds={ds} dep={d} api={historyApi} lang={ctx.lang} />}
      usualArrival={historyApi && leg && to?.terminal === 'PABT' ? today => <UsualArrival ds={ds} dep={d} toStopId={leg.toStopId} today={today} api={historyApi} lang={ctx.lang} /> : undefined}
      time={(at, estimated) => <DepartureClock ctx={ctx} at={at} estimated={estimated} />} />
  );
  const arrivesFirst = to?.terminal === 'GWB' ? t.leave.arrivesFirstGwb
    : t.leave.arrivesFirst(isNyTerminal(to?.terminal) ? t.leave.newYork : to?.city ?? '');
  const rowItem = ({ d, arr, live }: typeof rows[number], i: number) => {
    const shown = live?.boarding?.at ?? d.departs;
    const reasonId = `${evidencePrefix}-${d.tripInstanceId}`;
    const reason = live && homeArrivalReason(ctx, d, live);
    const observedAt = live?.boarding?.observedAt ?? live?.arrival?.observedAt;
    const gate = departureGate(ds, d, ctx.gates);
    return <li key={d.tripInstanceId} data-arrival-kind={live?.kind ?? 'scheduled'} data-trip-instance={d.tripInstanceId}>
      <button className={`dep ${live ? 'dep-has-live' : ''} ${i === 0 ? 'dep-next' : ''} ${i % 2 === 0 ? 'dep-alt' : ''}`} aria-describedby={live ? reasonId : undefined} onClick={() => onDeparture(d, leg!)}>
        <span className="dep-route"><RouteBadge ds={ds} routeId={d.route.id} />
          <span className="dep-right"><span className="dep-min">{live?.kind === 'cancelled' ? t.live.rows.cancelledShort : shown < now && live ? t.live.rows.timePassed : t.busCountdown(minutesUntil(now, shown))}</span></span>
        </span>
        <span className="dep-main">
          {live?.boarding && <span className="sr-only">{t.dash.live}.</span>}
          {isTurnpikeExpress(d.route.shortName, d.pattern.headsign) && <span className="dep-sub">{routeHeadsign(d.pattern.headsign, d.route.shortName, t.gateTurnpikeExpress)}</span>}
          {departureTimes({ d, arr, live })}
          <RouteDistance value={distance(d)} lang={ctx.lang} now={now} />
          {!live && soonest?.index === i && <span className="tag tag-first">{arrivesFirst}</span>}
          {plan && !canWalkTo({ dep: { ...d, departs: shown } }, now, plan) && <span className="dep-toosoon">{t.leave.tooSoon}</span>}
          {gate && !(live && gate.status === 'unknown') && <span className="dep-gate" data-status={gate.status}><GateText t={t} g={gate} /></span>}
        </span>
      </button>
      {live && <EvidenceLine t={t} now={now} observedAt={observedAt} live={live} reason={reason} gateUnknown={gate?.status === 'unknown'} id={reasonId} />}
    </li>;
  };
  // The dashboard's LED boards (#101): route and destination on the black board, minutes on the tile beside it,
  // and the clock times, evidence, gate and cancellations kept on the compact line underneath.
  const boardItem = ({ d, arr, live }: typeof rows[number], i: number) => {
    const shown = live?.boarding?.at ?? d.departs;
    const reasonId = `${evidencePrefix}-${d.tripInstanceId}`;
    const reason = live && homeArrivalReason(ctx, d, live);
    const observedAt = live?.boarding?.observedAt ?? live?.arrival?.observedAt;
    const gate = departureGate(ds, d, ctx.gates);
    const tile = boardCountdown(ctx, d, live);
    const dest = boardDestination(ds, d, t);
    return <li key={d.tripInstanceId} data-arrival-kind={live?.kind ?? 'scheduled'} data-trip-instance={d.tripInstanceId}>
      <button className={`dep dep-board ${live ? 'dep-has-live' : ''} ${i === 0 ? 'dep-next' : ''}`} data-cancelled={live?.kind === 'cancelled' || undefined} aria-describedby={live ? reasonId : undefined} onClick={() => onDeparture(d, leg!)}>
        <span className="dep-route dep-led">
          <RouteBadge ds={ds} routeId={d.route.id} />
          <span className="dep-dest"><span className="dep-dest-main">{dest.main}</span>{dest.sub && <span className="dep-dest-sub">{dest.sub}</span>}</span>
          <span className="dep-right sr-only"><span className="dep-min">{tile.text}</span></span>
          {live?.kind !== 'cancelled' && !(shown < now && live) && (live?.gpsObservedAt !== undefined || SIM_GPS) && <GpsSign />}
        </span>
        <MinutesTile t={t} {...tile} />
        <span className="sr-only">. {live?.kind === 'live' ? t.dash.live : t.dash.scheduled}.</span>
        <span className="dep-main">
          {departureTimes({ d, arr, live })}
          <RouteDistance value={distance(d)} lang={ctx.lang} now={now} />
          {!live && soonest?.index === i && <span className="tag tag-first">{arrivesFirst}</span>}
          {plan && !canWalkTo({ dep: { ...d, departs: shown } }, now, plan) && <span className="dep-toosoon">{t.leave.tooSoon}</span>}
          {gate && !(live && gate.status === 'unknown') && <span className="dep-gate" data-status={gate.status}><GateText t={t} g={gate} /></span>}
        </span>
      </button>
      {live && <EvidenceLine t={t} now={now} observedAt={observedAt} live={live} reason={reason} gateUnknown={gate?.status === 'unknown'} id={reasonId} quietPrediction />}
    </li>;
  };
  const header = <>
  <div className="commute-header">
    {editing ? (
      <div className="commute-edit">
        <label className="rename">{t.rename}
          <input defaultValue={fav.label} onBlur={(e) => onRename(e.currentTarget.value)} />
        </label>
      </div>
    ) : <>
      {customName ? <div className="commute-sign"><h2 className="commute-led"><SignText text={fav.label} /></h2></div>
        : <h2 className="sr-only">{fullLeg}</h2>}
      <div className="commute-places" ref={places}>
        <HighwayPlace place={origin} label={t.commuteFrom} end="from" t={t} onCity={leg ? () => onChoose('from', 'city') : undefined} onStop={leg ? () => onChoose('from', 'stop') : undefined} />
        {/* In New York there is only one way to go (D97), so there is nothing to turn around. */}
        {!dash?.homebound && <button ref={reverseButton} className="commute-reverse" aria-label={t.reverse} aria-pressed={rev} onClick={reverseTrip}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4" /></svg>
        </button>}
        {destination && <HighwayPlace place={destination} label={t.commuteToLabel} end="to" t={t} onCity={() => onChoose('to', 'city')} onStop={() => onChoose('to', 'stop')} />}
      </div>
    </>}
    {/* Keep edit height stable when blur saves a new name, so Done does not move mid-tap. */}
    {editing && leg && <p className="leg">{title}</p>}
    {/* One compact row of actions, so the next buses sit right under the signs. */}
    {!editing && leg && from && to ? <StopSign key={`${from.id}-${to.id}`} ds={ds} from={from} to={to} routeIds={leg.routeIds} now={now} t={t}
      actions={trigger => <div className="commute-controls">
        {!plan && !planning && <button ref={planButton} className="chip leave-set" onClick={() => setPlanning(true)}><span aria-hidden="true">⏱ </span><ButtonLabel translate={other => other.leave.set}>{t.leave.set}</ButtonLabel></button>}
        {/* On the Dashboard the same action sits under Next arrivals instead (#32 step 3). */}
        {!dash && <button className="chip rescue-chip" onClick={() => onRescue(leg, to.terminal ? 'other' : 'home', leg.routeIds.length === 1 ? leg.routeIds[0] : undefined)}><ButtonLabel translate={other => nyNowLabel(to.terminal, other, hasStopLocations(ds))}>{nyNowLabel(to.terminal, t, hasStopLocations(ds))}</ButtonLabel></button>}
        {trigger}
      </div>} /> : null}
  </div>
  </>;
  const planBlock = leg && (planning
    ? <LeavePlanForm ctx={ctx} plan={plan} onDone={(p) => { if (p !== 'cancel') onLeavePlan(p); setPlanning(false); }} />
    : plan && <LeaveBy ctx={ctx} plan={plan} options={reachable} onEdit={() => setPlanning(true)} editRef={planButton} />);
  // One small line under the buses when every one of them is a local (D53, D135).
  const expressLine = express && leg && <NextExpressLine ctx={ctx} dep={express} live={expressLive(express)} arrives={arrivalAt(ds, express, leg.toStopId)} toCity={isNyTerminal(to?.terminal)} showAge={!dash} />;
  const extras = <>
  {soonest && rows[soonest.index] && <p className="small leave-why">{t.leave.arrivesFirstWhy(
    routeLabel(rows[soonest.index]!.d.route.shortName, t.gateTurnpikeExpress),
    `${rows[soonest.index]!.d.estimated ? '~' : ''}${formatTime12(rows[soonest.index]!.d.departs, ctx.tz, ctx.lang)}`, soonest.laterMin, soonest.earlierMin, soonest.estimated)}</p>}
  {anyEstimated && <p className="muted small">{t.estimatedNote}</p>}
  </>;
  const editActions = <div className="edit-row">
    <button onClick={() => onMove(-1)} disabled={first}>↑ {t.moveUp}</button>
    <button onClick={() => onMove(1)} disabled={last}>↓ {t.moveDown}</button>
    <button className="danger" onClick={onRemove}>{t.remove}</button>
  </div>;
  if (dash) {
    const d = t.dash;
    const endOf = (reversedView: boolean) => ds.stops.find(s => s.id === (legFor(ds, fav, reversedView)?.toStopId ?? (reversedView ? fav.fromStopId : fav.toStopId)));
    const outEnd = endOf(false), backEnd = endOf(true);
    const nyIsBack = !isNyTerminal(outEnd?.terminal) && isNyTerminal(backEnd?.terminal);
    const choice = (reversedView: boolean): DirectionChoice => {
      const end = reversedView ? backEnd : outEnd, ny = isNyTerminal(end?.terminal);
      const other = reversedView ? outEnd : backEnd;
      const label = ny ? d.toNewYork : isNyTerminal(other?.terminal) ? d.toNewJersey : d.toPlace(commutePlace(end, displayStopName(end, t), !!ds.meta.transcribed, t, verifiedCities).name);
      return { key: reversedView ? 'back' : 'out', label, icon: ny ? 'ny' : 'nj', pressed: rev === reversedView, onPress: reverseTrip };
    };
    const choices = nyIsBack ? [choice(true), choice(false)] : [choice(false), choice(true)];
    const fromLabel = isNyTerminal(from?.terminal) ? nyTerminalName(from.terminal, t, true) : stopPlace(stopName(fromId));
    // The pill's age covers every live time in the panel, the express line's too.
    const oldestPrediction = Math.min(...[...rows, { live: express && expressLive(express) }].flatMap(({ live }) =>
      [live?.boarding?.observedAt, live?.arrival?.observedAt].filter((at): at is number => at !== undefined)));
    const anyLive = Number.isFinite(oldestPrediction) && !legGone;
    // The connection map follows the next bus that will actually carry the rider: a cancelled bus, or one that
    // skips the rider's boarding or destination stop, stays on the board but is not drawn as their connection.
    const next = rows.find(r => r.live?.kind !== 'cancelled' && r.live?.kind !== 'boarding-skipped' && r.live?.kind !== 'destination-skipped');
    return (
      <article className="card fav fav-dashboard" data-favorite-id={fav.id} aria-label={customName ? `${fav.label}: ${fullLeg}` : fullLeg}>
        {/* Two columns on a wide screen, as in the Dec 2 mock-up; on a phone the wrappers take no part in the layout. */}
        {!editing && <div className="dash-col">
          <DirectionPanel t={t} choices={choices} homebound={dash.homebound} fromLabel={fromLabel} onFrom={leg ? () => onChoose('from', 'stop') : undefined} onLocation={dash.onLocation}
            zones={leg && !legGone ? tripZones(ds, leg.routeIds, leg.fromStopId, leg.toStopId) : undefined}>
            {leg && !legGone && !ds.meta.demo && <TripNotices api={LIVE_API} ds={ds} lang={ctx.lang} now={now} routeIds={leg.routeIds} fromStopId={leg.fromStopId} toStopId={leg.toStopId} />}
          </DirectionPanel>
          <section className="dash-panel dash-arrivals" aria-labelledby={`${evidencePrefix}-arrivals`}>
            <div className="dash-section-head">
              <div><p className="dash-eyebrow">{d.atYourStop}</p><h2 className="dash-title" id={`${evidencePrefix}-arrivals`}>{from?.terminal ? d.nextDepartures : d.nextArrivals}</h2></div>
              <StatusPill t={t} liveAt={anyLive ? oldestPrediction : undefined} updatedAt={updatedAt} now={now} />
            </div>
            {!leg ? <p className="warn" role="alert">{t.noReturnStop}</p> : legGone ? <p className="warn" role="alert">{t.returnStopGone}</p> : deps.length === 0 ? <p className="muted">{t.noMoreToday}</p>
              : <ul className="deps dep-boards">{rows.map(boardItem)}</ul>}
            {!legGone && expressLine}
            {leg && !legGone && <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={leg.fromStopId} toStop={leg.toStopId} routeIds={leg.routeIds} lang={ctx.lang} now={now} api={LIVE_API} />}
            {leg && !legGone && <button type="button" className="dash-fullday" onClick={() => onAllDay(leg, title)}><BusIcon /><span>{d.fullDay}</span><ArrowRight /></button>}
            {/* "Get me home" right under the buses, not deep in Your trip where it went unnoticed (#32 step 3). */}
            {leg && to && <button type="button" className="dash-fullday dash-rescue rescue-chip" onClick={() => onRescue(leg, to.terminal ? 'other' : 'home', leg.routeIds.length === 1 ? leg.routeIds[0] : undefined)}>
              <RescueIcon /><span><ButtonLabel translate={other => nyNowLabel(to.terminal, other, hasStopLocations(ds))}>{nyNowLabel(to.terminal, t, hasStopLocations(ds))}</ButtonLabel></span><ArrowRight /></button>}
          </section>
        </div>}
        <div className="dash-col">
          {!editing && leg && next && <HomeConnection ds={ds} t={t} lang={ctx.lang} now={now} dep={next.d} toStopId={leg.toStopId} gps={dash.gps(next.d, leg.toStopId)} onDetails={() => onDeparture(next.d, leg)} />}
        {!tripShown
          ? <button type="button" className="dash-panel dash-trip-open" aria-expanded={false} autoFocus={tripToggled.current} onClick={() => { tripToggled.current = true; setTripOpen(true); }}><span>{d.editTrip}</span><ArrowRight /></button>
          : <section className="dash-panel dash-trip" aria-label={d.yourTrip}>
          <div className="dash-section-head"><p className="dash-eyebrow">{d.yourTrip}</p>
            <span className="dash-trip-actions">{editToggle}{tripOpen && !editing && !planning && !plan && <button className="ghost" aria-expanded autoFocus={tripToggled.current} onClick={() => { tripToggled.current = true; setTripOpen(false); }}>{d.closeTrip}</button>}</span></div>
          {header}
          {editing ? editActions : <>
            {planBlock}
            {extras}
            {leg && deps.length > 0 && <p className="muted small tap-hint">{t.tapHint}</p>}
          </>}
        </section>}
        </div>
      </article>
    );
  }
  return (
    <article className="card fav" data-favorite-id={fav.id} aria-label={customName ? `${fav.label}: ${fullLeg}` : fullLeg}>
      {header}
      {!leg && !editing ? <p className="warn" role="alert">{t.noReturnStop}</p> : editing ? editActions : (
        <>
          {planBlock}
          {!leg ? null : legGone ? <p className="warn" role="alert">{t.returnStopGone}</p> : deps.length === 0 ? <p className="muted">{t.noMoreToday}</p> : (
            <ul className="deps">
              {rows.map(rowItem)}
            </ul>
          )}
          {!legGone && expressLine}
          {leg && !legGone && <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={leg.fromStopId} toStop={leg.toStopId} routeIds={leg.routeIds} lang={ctx.lang} now={now} api={LIVE_API} />}
          {extras}
          {leg && <div className="row-between card-foot">
            <button className="link" onClick={() => onAllDay(leg, title)}>{t.allDay} →</button>
            {deps.length > 0 && <span className="muted small tap-hint">{t.tapHint}</span>}
          </div>}
        </>
      )}
    </article>
  );
}

/** Schedules tab (#101): the full-day timetable of each saved trip, both ways, and the train times. */
function SchedulesScreen({ ctx, favorites, onAllDay, onTrain, onFind }: { ctx: Ctx; favorites: Favorite[]; onAllDay: (leg: Leg, title: string) => void; onTrain: () => void; onFind: () => void }) {
  const { ds, t, stopName } = ctx, d = t.dash;
  const legs = favorites.flatMap(f => [false, true].flatMap(rev => { const leg = legFor(ds, f, rev); return leg ? [{ key: `${f.id}-${rev}`, leg, title: `${stopName(leg.fromStopId)} → ${stopName(leg.toStopId)}` }] : []; }));
  return <section className="card tab-screen" aria-labelledby="schedules-title">
    <h1 id="schedules-title">{d.schedulesTitle}</h1>
    <p>{d.schedulesIntro}</p>
    {legs.length ? <ul className="tab-list">{legs.map(l => <li key={l.key}>
      <button type="button" className="tab-row" onClick={() => onAllDay(l.leg, l.title)}><BusIcon /><span>{d.fullDayFor(l.title)}</span><ArrowRight /></button>
    </li>)}</ul> : <><p className="muted">{d.schedulesNone}</p><p><button className="chip" onClick={onFind}>{t.findStop}</button></p></>}
    <p><button type="button" className="tab-row tab-train" onClick={onTrain}><span>{t.journey.trainMode}</span><ArrowRight /></button></p>
  </section>;
}

/** The saved boarding stop and upcoming buses on each route that serves both ends of the trip. */
function RoutesStop({ ctx, fav, reversed, count, onReverse, onChangeStop, onDeparture, onAllDay }: {
  ctx: Ctx; fav: Favorite; reversed: boolean; count: number; onReverse: () => void; onChangeStop: () => void;
  onDeparture: (d: Departure, leg: Leg) => void; onAllDay: (leg: Leg, title: string) => void;
}) {
  const { ds, t, now } = ctx, d = t.dash, r = d.routes;
  const saved = legFor(ds, fav, reversed);
  const [only, setOnly] = useState('');
  const verified = ds.meta.stopCities?.state === 'verified';
  const routeIds = useMemo(() => {
    if (!saved) return [];
    // Count a route only where riders may board at the saved stop and get off at the other (GTFS pickup/drop-off rules).
    const ids = new Set(ds.patterns.filter(p => p.stopIds.some((id, a) => samePlace(ds, id, saved.fromStopId) && !p.noPickup?.includes(a)
      && p.stopIds.some((id2, b) => b > a && samePlace(ds, id2, saved.toStopId) && !p.noDropOff?.includes(b)))).map(p => p.routeId));
    return ds.routes.filter(x => ids.has(x.id)).map(x => x.id);
  }, [ds, saved?.fromStopId, saved?.toStopId]);
  const shownRoutes = only && routeIds.includes(only) ? [only] : routeIds;
  const model = saved && shownRoutes.length
    ? upcomingCandidates(ds, { stopId: saved.fromStopId, toStopId: saved.toStopId, routeIds: shownRoutes }, now, count)
    : undefined;
  const { live, evidence } = useLiveDepartureLookup(ds, saved && model ? model.candidates.map(dep => requestFor(ds, dep, saved.toStopId)) : [], now);
  const evidencePrefix = useId();
  // The saved stop's card takes focus when the tab opens, so a phone does not scroll past it to the stop search.
  const title = useRef<HTMLHeadingElement>(null);
  // Coming back to this tab with Back keeps the rider's place instead of jumping to the card.
  useEffect(() => { title.current?.focus({ preventScroll: window.scrollY > 0 }); }, []);
  // Same two buttons as the Dashboard: which way the saved trip runs (#101 mock-up 01).
  const endOf = (rv: boolean) => ds.stops.find(s => s.id === (legFor(ds, fav, rv)?.toStopId ?? (rv ? fav.fromStopId : fav.toStopId)));
  const outEnd = endOf(false), backEnd = endOf(true);
  const choice = (rv: boolean): DirectionChoice => {
    const end = rv ? backEnd : outEnd, other = rv ? outEnd : backEnd, ny = isNyTerminal(end?.terminal);
    const label = ny ? d.toNewYork : isNyTerminal(other?.terminal) ? d.toNewJersey : d.toPlace(commutePlace(end, displayStopName(end, t), !!ds.meta.transcribed, t, verified).name);
    return { key: rv ? 'back' : 'out', label, icon: ny ? 'ny' : 'nj', pressed: reversed === rv, onPress: onReverse };
  };
  const nyIsBack = !isNyTerminal(outEnd?.terminal) && isNyTerminal(backEnd?.terminal);
  const directions = <DirectionPanel t={t} choices={nyIsBack ? [choice(true), choice(false)] : [choice(false), choice(true)]} />;
  // A direction with no bus keeps the direction buttons while the other way still runs, so the rider can switch back.
  if (!saved) return reversed ? <>{directions}<p className="warn" role="alert">{t.noReturnStop}</p></> : null;
  if (!model) return reversed || legFor(ds, fav, true) ? directions : null;
  const from = ds.stops.find(s => s.id === saved.fromStopId), to = ds.stops.find(s => s.id === saved.toStopId);
  const town = isNyTerminal(from?.terminal) ? nyTerminalName(from.terminal, t, true) : verified && from?.city ? from.city : stopLabel(displayStopName(from, t, '')).town;
  const place = to?.terminal === 'GWB' ? t.commuteGwb : isNyTerminal(to?.terminal) ? t.commuteNewYork : commutePlace(to, displayStopName(to, t), !!ds.meta.transcribed, t, verified).name;
  const leg: Leg = { fromStopId: saved.fromStopId, toStopId: saved.toStopId, routeIds: shownRoutes };
  const deps = live ? selectUpcoming(model, dep => evidence(dep, leg.toStopId), now, count) : model.ahead.slice(0, count);
  const routeName = (id: string) => routeLabel(ds.routes.find(x => x.id === id)?.shortName ?? id, t.gateTurnpikeExpress);
  const oldestPrediction = Math.min(...deps.flatMap(dep => { const row = evidence(dep, leg.toStopId);
    return [row?.boarding?.observedAt, row?.arrival?.observedAt].filter((at): at is number => at !== undefined); }));
  return <>
    {directions}
    <section className="dash-panel routes-stop" aria-labelledby="routes-stop-title">
      <div className="dash-section-head">
        <div>
          <p className="dash-eyebrow">{r.eyebrow}</p>
          <h2 id="routes-stop-title" ref={title} tabIndex={-1} className="dash-title"><SignText text={ctx.stopName(saved.fromStopId)} /></h2>
        </div>
        <button type="button" className="dash-outline" onClick={onChangeStop}>{r.changeStop}<ArrowRight /></button>
      </div>
      <p className="routes-stop-facts"><span><Pin />{town}</span><span><BusIcon />{r.routesTo(routeIds.length, place)}</span></p>
      <div className="dash-section-head routes-arrivals-head">
        <h3 className="dash-title">{from?.terminal ? d.nextDepartures : d.nextArrivals}</h3>
        {routeIds.length > 1 && <label className="routes-filter"><span className="sr-only">{r.filter}</span><FilterIcon />
          <select value={only} onChange={e => setOnly(e.currentTarget.value)}>
            <option value="">{r.allRoutes(routeIds.length)}</option>
            {routeIds.map(id => <option key={id} value={id}>{routeName(id)}</option>)}
          </select></label>}
      </div>
      {Number.isFinite(oldestPrediction) && <p className="dash-arrival-source small muted">{d.liveUpdated(Math.max(0, Math.floor((now - oldestPrediction) / 1000)))}</p>}
      {deps.length === 0 ? <p className="muted">{t.noMoreToday}</p> : <ul className="deps dep-boards routes-boards">{deps.map(dep => {
        const row = evidence(dep, leg.toStopId);
        const dest = boardDestination(ds, dep, t), tile = boardCountdown(ctx, dep, row);
        const reasonId = `${evidencePrefix}-${dep.tripInstanceId}`;
        return <li key={dep.tripInstanceId} data-trip-instance={dep.tripInstanceId} data-arrival-kind={row?.kind ?? 'scheduled'}>
          <button type="button" className={`dep dep-board${row ? ' dep-has-live' : ''}`} aria-describedby={row ? reasonId : undefined}
            data-cancelled={row?.kind === 'cancelled' || undefined} onClick={() => onDeparture(dep, leg)}>
            <span className="dep-route dep-led">
              <RouteBadge ds={ds} routeId={dep.route.id} />
              <span className="dep-dest"><span className="dep-dest-main">{dest.main}</span>{dest.sub && <span className="dep-dest-sub">{dest.sub}</span>}</span>
              <span className="sr-only">, {tile.text}</span>
            </span>
            <MinutesTile t={t} {...tile} />
            <span className="dep-main">
              <DepartureTimes now={now} evidence={row ?? { kind: 'unavailable' }} boarding={dep.departs} boardingEstimated={dep.estimated}
                arrival={arrivalAt(ds, dep, leg.toStopId)} destination={isNyTerminal(to?.terminal) ? nyTerminalName(to.terminal, t) : ctx.stopName(leg.toStopId)}
                t={t} showBoardingSource
                time={(at, estimated) => <DepartureClock ctx={ctx} at={at} estimated={estimated} />} />
            </span>
          </button>
          {row && <EvidenceLine t={t} now={now} observedAt={row.boarding?.observedAt ?? row.arrival?.observedAt}
            live={row} reason={homeArrivalReason(ctx, dep, row)} gateUnknown={false} id={reasonId} quietPrediction />}
          <div className="routes-row-foot">
            <button type="button" className="routes-lock" onClick={() => onDeparture(dep, leg)}>{t.lockBus}<ArrowRight /></button>
          </div>
        </li>;
      })}</ul>}
      <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={leg.fromStopId} toStop={leg.toStopId} routeIds={shownRoutes} lang={ctx.lang} now={now} api={LIVE_API} />
      <button type="button" className="dash-fullday" onClick={() => onAllDay(leg, `${ctx.stopName(leg.fromStopId)} → ${place}`)}><BusIcon /><span>{r.fullDayFor(town)}</span><ArrowRight /></button>
    </section>
  </>;
}

function GatesScreen({ ctx, favorites, onGuide }: { ctx: Ctx; favorites: Favorite[]; onGuide: () => void }) {
  const { ds, t, lang, now } = ctx;
  const myRoutes = useMemo(() => {
    const pabt = new Set(ds.stops.filter(s => s.terminal === 'PABT').map(s => s.id));
    return new Set(favorites.flatMap(favorite => [false, true].flatMap(reversed => {
      const leg = legFor(ds, favorite, reversed);
      if (!leg || !pabt.has(leg.fromStopId)) return [];
      return stopSignRoutes(ds, leg.fromStopId, leg.toStopId, leg.routeIds).map(route => routeNumber(route.toUpperCase()));
    })));
  }, [ds, favorites]);
  return <PabtBoard api={ds.meta.demo ? undefined : LIVE_API} myRoutes={myRoutes} now={now} t={t} lang={lang} onGuide={onGuide} />;
}

/** The row's live line. An unconfirmed gate joins its first line, so the two never stack. */
function EvidenceLine({ t, now, observedAt, live, reason, gateUnknown, id, quietPrediction }: {
  t: Strings; now: number; observedAt?: number; live: DepartureEvidence; reason?: string; gateUnknown: boolean; id: string; quietPrediction?: boolean;
}) {
  const source = observedAt !== undefined ? t.live.rows.sourceAge(Math.max(0, Math.floor((now - observedAt) / 1000)))
    : live.reportedAt !== undefined ? t.live.rows.reportAge(Math.max(0, Math.floor((now - live.reportedAt) / 1000))) : undefined;
  const why = live.kind !== 'live' ? reason : undefined;
  if (quietPrediction && observedAt !== undefined) return <p id={id} className={gateUnknown || why ? 'dep-evidence' : 'sr-only'}>
    <span className="dep-source sr-only">{source}</span>
    {gateUnknown && <span className="dep-gate" data-status="unknown">{t.gateUnknown}</span>}
    {why && <span className="dep-reason">{gateUnknown && ' · '}{why}</span>}
  </p>;
  const lead = gateUnknown ? <><span className="dep-gate" data-status="unknown">{t.gateUnknown}</span> · </> : null;
  if (source === undefined && why === undefined && !lead) return null;
  return <p id={id} className="dep-evidence">
    {source !== undefined && <span className="dep-source">{lead}{source}</span>}
    {why !== undefined && <span className="dep-reason">{source === undefined && lead}{why}</span>}
    {source === undefined && why === undefined && lead && <span className="dep-reason"><span className="dep-gate" data-status="unknown">{t.gateUnknown}</span></span>}
  </p>;
}

function homeArrivalReason(ctx: Ctx, dep: Departure, evidence: DepartureEvidence): string | undefined {
  const l = ctx.t.live.rows;
  if (evidence.kind === 'no-prediction') {
    const starts = tripStopTimes(ctx.ds, dep)[0]?.at;
    if (starts && starts > ctx.now) return l.notStarted(formatTime12(starts, ctx.tz, ctx.lang) + (localYmd(starts, ctx.tz) !== localYmd(ctx.now, ctx.tz) ? ' · ' + fmtYmd(localYmd(starts, ctx.tz), ctx.lang) : ''));
  }
  // D113: a plain "no live data, showing the schedule" line is left out; only a real problem gets words.
  return evidence.kind === 'unavailable' || evidence.kind === 'stale' ? undefined : l.reasons[evidence.kind];
}

/** Leave-by countdown and arrive-by line for one direction of a saved commute (issue #54). Scheduled times only. */
function LeaveBy({ ctx, plan, options, onEdit, editRef }: { ctx: Ctx; plan: LeavePlan; options: LeaveOption[]; onEdit: () => void; editRef: Ref<HTMLButtonElement> }) {
  const { t, now, tz, lang } = ctx;
  const l = t.leave;
  const clock = (at: number, estimated = false) => `${estimated ? '~' : ''}${formatTime12(at, tz, lang)}`;
  const advice = leaveAdvice(options, now, plan);
  const deadline = plan.arriveBy ? arriveByDeadline(now, plan.arriveBy, tz) : undefined;
  const pick = deadline !== undefined && deadline - now <= ARRIVE_BY_WINDOW_MS ? arriveByPick(options, now, plan, deadline) : undefined;
  return (
    <div className="leave-by">
      <div className="row-between">
        <p className="leave-count"><strong>{advice.kind === 'leave_in' ? l.leaveIn(advice.minutes) : advice.kind === 'leave_now' ? l.leaveNow : l.none}</strong></p>
        <button ref={editRef} className="ghost" onClick={onEdit}>{l.edit}</button>
      </div>
      {advice.kind === 'leave_in' && <p className="small">{l.forBus(clock(advice.boardsAt ?? advice.dep.departs, advice.boardsAt === undefined && advice.dep.estimated), plan.walkMin, plan.cushionMin)}</p>}
      {advice.kind === 'leave_now' && <p className="small">{l.spareLeft(clock(advice.boardsAt ?? advice.dep.departs, advice.boardsAt === undefined && advice.dep.estimated), advice.spareMin, plan.cushionMin)}</p>}
      {pick && <p className="small leave-arrive">{pick.kind === 'pick'
        ? pick.leaveNow
          ? l.arrivePickNow(clock(pick.deadline), clock(pick.option.dep.departs, pick.option.dep.estimated), clock(pick.option.arrives.at, pick.option.arrives.estimated))
          : l.arrivePick(clock(pick.deadline), clock(pick.leaveAt, pick.option.dep.estimated), clock(pick.option.dep.departs, pick.option.dep.estimated), clock(pick.option.arrives.at, pick.option.arrives.estimated))
        : pick.kind === 'none_in_time' ? l.arriveNone(clock(pick.deadline)) : l.arriveUnknown(clock(pick.deadline))}</p>}
      <p className="muted small">{l.note}</p>
    </div>
  );
}

function LeavePlanForm({ ctx, plan, onDone }: { ctx: Ctx; plan?: LeavePlan; onDone: (p: LeavePlan | undefined | 'cancel') => void }) {
  const l = ctx.t.leave;
  const [walk, setWalk] = useState(String(plan?.walkMin ?? 5));
  const [cushion, setCushion] = useState(String(plan?.cushionMin ?? 2));
  const [by, setBy] = useState(plan?.arriveBy ?? '');
  const [bad, setBad] = useState(false);
  const errorId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  function save() {
    const w = Number(walk), c = Number(cushion);
    const ok = (v: number, max: number) => walk.trim() !== '' && Number.isInteger(v) && v >= 0 && v <= max;
    if (!ok(w, MAX_WALK_MIN) || cushion.trim() === '' || !ok(c, MAX_CUSHION_MIN)) { setBad(true); return; }
    onDone({ walkMin: w, cushionMin: c, ...(/^\d{2}:\d{2}$/.test(by) ? { arriveBy: by } : {}) });
  }
  return (
    <div className="leave-form">
      <h3 tabIndex={-1} ref={heading}>{l.formTitle}</h3>
      <label>{l.walk}<input type="number" inputMode="numeric" min={0} max={MAX_WALK_MIN} value={walk} aria-invalid={bad || undefined} aria-describedby={bad ? errorId : undefined} onChange={(e) => setWalk(e.currentTarget.value)} /></label>
      <label>{l.cushion}<input type="number" inputMode="numeric" min={0} max={MAX_CUSHION_MIN} value={cushion} aria-invalid={bad || undefined} aria-describedby={bad ? errorId : undefined} onChange={(e) => setCushion(e.currentTarget.value)} /></label>
      <label>{l.arriveBy}<input type="time" value={by} onChange={(e) => setBy(e.currentTarget.value)} /></label>
      {bad && <p className="warn small" role="alert" id={errorId}>{l.invalid}</p>}
      <p className="muted small">{l.help}</p>
      <div className="edit-row">
        <button className="primary" onClick={save}>{l.save}</button>
        {plan && <button className="danger" onClick={() => onDone(undefined)}>{l.clear}</button>}
        <button className="ghost" onClick={() => onDone('cancel')}>{l.cancel}</button>
      </div>
    </div>
  );
}

function Search({ ctx, onSave, nearMe }: { ctx: Ctx; onSave: (f: Favorite) => void; nearMe?: boolean | undefined }) {
  const { ds, t, lang, stopName } = ctx;
  const [q, setQ] = useState(''), [stop, setStop] = useState<Stop>(), [dest, setDest] = useState<string>();
  const [city, setCity] = useState<string>();
  // Jeff, Dec 4: pick a direction first, which halves the stops to look through.
  const [bound, setBound] = useState<Bound>('ny');
  const bounds = useMemo(() => stopBounds(ds), [ds]);
  const goesBound = (s: Stop) => bounds.get(s.id)?.has(bound) ?? false;
  // Jeff, Dec 4: when location is already allowed, list nearby stops without another tap.
  const [located, setLocated] = useState(false);
  useEffect(() => {
    let live = true;
    navigator.permissions?.query({ name: 'geolocation' }).then(p => { if (live && p.state === 'granted') setLocated(true); }, () => undefined);
    return () => { live = false; };
  }, []);
  const previousView = useRef({ city, stop });
  const heading = useRef<HTMLHeadingElement>(null);
  const [saveError, setSaveError] = useState(false), submitted = useRef(false), destinationHeading = useRef<HTMLHeadingElement>(null);
  const towns = useMemo(() => cityStopGroups(ds, cityBoardingStops(ds, []).filter(s => bounds.get(s.id)?.has(bound)), lang), [ds, lang, bounds, bound]);
  const cityLabel = (name: string) => name === 'New York' ? t.commuteNewYork : name || t.selection.unknownCity;
  const fold = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const visibleTowns = city === undefined ? towns.filter(town => fold(cityLabel(town.city)).includes(fold(q.trim()))) : [];
  const shown = useCallback((s: Stop) => displayStopName(s, t), [t]); // Search the name the rider sees (CodeRabbit #424).
  const results = useMemo(() => {
    if (city === undefined) return searchStops({ ...ds, stops: ds.stops.filter(goesBound) }, q, undefined, shown); // Name/code search within the chosen direction.
    const stops = towns.find(town => town.city === city)?.stops ?? [];
    return q.trim() ? searchStops({ ...ds, stops }, q, stops.length, shown) : stops;
  }, [ds, q, city, towns, bounds, bound, shown]); // eslint-disable-line react-hooks/exhaustive-deps
  // A name or code that matches only stops going the other way says so, instead of "no results".
  const otherWayOnly = useMemo(() => !results.length && matchesOtherWay(ds, bounds, bound, q, city, shown), [ds, q, city, results, bounds, bound, shown]);
  // On the Routes & stops tab the saved stop's card is focused first (RoutesStop); the search never takes that focus away
  // (also when development StrictMode runs this effect twice). Only the shortcut's initial view focuses NearMe.
  useEffect(() => {
    const changedView = previousView.current.city !== city || previousView.current.stop !== stop;
    previousView.current = { city, stop };
    if (!stop && (!nearMe || changedView) && document.activeElement?.id !== 'routes-stop-title') heading.current?.focus();
  }, [city, stop, nearMe]);
  const destinations = useMemo(() => stop ? destinationsFrom(ds, stop.id) : [], [ds, stop]);
  const groups = useMemo(() => destinationGroups(ds, stop?.id ?? '', destinations), [ds, stop, destinations]);
  const info = stop && boardingInfo(ds, stop.id, t.gateTurnpikeExpress), check = stop && dest ? checkDirection(ds, stop.id, dest) : undefined;
  const pick = (s: Stop) => { setStop(s); setSaveError(false); };
  // Keep NearMe mounted for this search visit, including during stop selection. Hiding a view must
  // not consume another shortcut tap, discard nearby results or take focus away from the search input.
  const nearMeVisible = !stop && !q && city === undefined;
  const boundChoice = <div role="group" aria-label={t.bound.label} className="bound-choice">
      {(['ny', 'nj'] as const).map(b => <button key={b} type="button" className="chip" aria-pressed={bound === b} data-selected={bound === b ? 'true' : undefined} onClick={() => setBound(b)}>{t.bound[b]}</button>)}
    </div>;
  const search = <section className="find-stop-towns" hidden={!!stop}>
    <h1 ref={heading} tabIndex={-1}>{city === undefined ? t.findStop : <>{t.findStop}: <SignText text={cityLabel(city)} /></>}</h1>
    {city !== undefined && <button type="button" className="link" onClick={() => { setCity(undefined); setQ(''); }}>{t.cityPicker.changeCity}</button>}
<NearMe ds={ds} t={t} onPick={pick} visible={nearMeVisible} autoAsk={!!nearMe || located} filter={goesBound} leading={boundChoice} collapsed={!nearMeVisible} onExpand={() => { setCity(undefined); setQ(''); }} />
    <search aria-label={t.findStop}>
      <label htmlFor="stop-search">{city === undefined ? t.findStop : t.cityPicker.searchStop}</label>
      <input id="stop-search" name="stop-search" className="search" type="search" value={q} placeholder={t.searchPlaceholder} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="search" onChange={e => setQ(e.currentTarget.value)} />
      {visibleTowns.length > 0 && <><h2>{t.cityPicker.city}</h2><ul className="results city-stop-results">
        {visibleTowns.map(town => <li key={town.city}><button type="button" className="city-choice" onClick={() => { setCity(town.city); setQ(''); }}><strong>{cityLabel(town.city)}</strong><span className="muted small">{town.stops.length}</span></button></li>)}
      </ul></>}
      {results.length > 0 && <>{city === undefined && <h2>{t.cityPicker.stop}</h2>}<ul className="results city-stop-results">
        {results.map(s => <li key={s.id}><StopChoice ds={ds} stop={s} t={t} onPick={pick} /></li>)}
      </ul></>}
      {q && !results.length && !visibleTowns.length && <p className="muted" role="status">{otherWayOnly ? t.bound.searchNone : t.noResults}</p>}
      {/* A town picked going one way may have no stops going the other (New York has none toward New York). */}
      {!q && city !== undefined && !results.length && <p className="muted" role="status">{t.bound.townNone}</p>}
    </search>
  </section>;
  if (!stop) return <>{search}</>;
  const destination = (s: Stop) => <button key={s.id} type="button" className="chip destination-choice" aria-pressed={dest === s.id} onClick={() => { setDest(s.id); setSaveError(false); }}>
    <span>{displayStopName(s, t)}</span>{s.code && <span className="small">{t.selection.stopNumber(s.code)}</span>}
  </button>;
  const terminal = groups.terminal[0]?.terminal;
  const terminalHeading = isNyTerminal(terminal) && groups.terminal.every(s => s.terminal === terminal)
    ? nyTerminalName(terminal, t) : t.commuteNewYork;
  // The bar behind the pinned button covers the list scrolling under it, so no row shows half-hidden beside the button.
  const saveButton = () => <div className="save-bar"><button type="submit" className="primary save-trip">{t.selection.save}</button></div>;
  return <>{search}<form className="trip-selection" onSubmit={e => {
    e.preventDefault();
    if (!dest || !check?.ok) { setSaveError(true); destinationHeading.current?.focus(); return; }
    if (submitted.current) return; submitted.current = true;
    onSave({ id: `${stop.id}>${dest}`, label: `${stop.name} → ${ds.stops.find(s => s.id === dest)?.name ?? t.unknownStop}`, fromStopId: stop.id, toStopId: dest, routeIds: [] });
  }}>
    <h1>{displayStopName(stop, t)}</h1>
    {/* Stop number and the change link share one line, wrapping only when there is no room (owner, #155). */}
    <div className="stop-number-row"><p>{stop.code ? t.selection.stopNumber(stop.code) : t.selection.numberUnknown}</p>
      <button type="button" className="link" onClick={() => { setStop(undefined); setDest(undefined); }}>{t.selection.change}</button></div>
    {info && info.headsigns.length > 0 && <><p>{t.busesHereGoTo}:</p><ul className="route-descriptions">{info.headsigns.map(text => <li key={text}>{text}</li>)}</ul></>}
    <h2 ref={destinationHeading} tabIndex={-1}>{t.whereTo}</h2>
    {dest && <p className="selected-destination"><strong>{t.selection.selected}:</strong> {stopName(dest)}</p>}
    {saveError && <p className="warn" role="alert">{check && !check.ok ? t.notServed : t.selection.choose}</p>}
    {groups.terminal.length > 0 && <div className="pinned-destinations"><h3>{terminalHeading}</h3><div className="choice-list">{groups.terminal.map(destination)}</div></div>}
    {groups.cities.length > 0 && <fieldset className="destination-cities"><legend>{t.selection.cities}</legend>{groups.cities.map(group => <details key={group.city || 'unknown'}>
      <summary>{group.city || t.selection.unknownCity} ({group.stops.length})</summary><div className="choice-list">{group.stops.map(destination)}</div>
    </details>)}</fieldset>}
    {!isNyTerminal(stop.terminal) && !destinations.some(s => isNyTerminal(s.terminal)) && <p className="warn small" role="note">{t.noTerminalFromHere}</p>}
    {check && !check.ok && check.reason === 'wrong-side' && <div className="warn" role="alert"><p>{t.wrongSide(`${displayStopName(check.useStop, t)}${check.useStop.code ? ' · ' + t.selection.stopNumber(check.useStop.code) : ''}`)}</p><button type="button" className="primary" onClick={() => pick(check.useStop)}>{t.useThatStop}</button></div>}
    {check && !check.ok && check.reason === 'not-served' && <div className="warn" role="alert">{t.notServed}</div>}
    {/* One Save trip, pinned to the bottom of the screen while the destinations scroll (owner, #155). */}
    {saveButton()}
  </form></>;
}

function Timetable({ ctx, leg, title, date: chosen, onDate, onDeparture }: { ctx: Ctx; leg: Leg; title: string; date?: string; onDate: (date: string) => void; onDeparture: (d: Departure) => void }) {
  const { ds, t, tz, now, lang } = ctx;
  const today = localYmd(now, tz);
  // The chosen day lives in the screen's history entry, so Back from a trip returns to it.
  const date = chosen && chosen >= today ? chosen : today;
  const setDate = onDate;
  const week = Array.from({ length: 7 }, (_, i) => addDays(today, i));
  // A notice can open a first changed day past this week; show it as its own selected tab.
  const days = week.includes(date) ? week : [...week, date];
  const list = departuresOn(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds, date });
  const rows = list.map((d) => ({ d, arr: arrivalAt(ds, d, leg.toStopId) }));
  const anyEstimated = rows.some((r) => r.d.estimated || r.arr?.estimated);
  // Same rule as the trip screen, per row: a listed bus already running when the clocks change shows the new
  // clock time. Only then is there anything to explain; other rows read exactly as printed.
  const dayClockChange = rows.map(({ d, arr }) => {
    const first = tripStopTimes(ds, d)[0];
    return first ? clockChangeBetween(first.at, arr?.at ?? d.departs, tz) : undefined;
  }).find(Boolean);
  const dayLabel = (d: string, i: number) => i === 0 ? t.today : i === 1 ? t.tomorrow :
    new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))));
  return (
    <section>
      <h1><SignText text={t.timetableTitle} /></h1>
      <p className="leg">{title}</p>
      <div className="choice-list" role="tablist">
        {days.map((d, i) => (
          <button key={d} role="tab" className="chip" aria-selected={d === date} data-selected={d === date ? 'true' : undefined} onClick={() => setDate(d)}
            data-weekend={weekdayIndex(d) >= 5 ? 'true' : undefined}>{dayLabel(d, i)}</button>
        ))}
      </div>
      {ds.meta.transcribed && isNjtHoliday(date) && <p className="warn small" role="note">{t.holidayOn}</p>}
      {dayClockChange && <p className="warn small" role="note">{dayClockChange === 'back' ? t.clockBackDay : t.clockAheadDay}</p>}
      <div className="timetable-scroll" role="region" aria-label={t.timetableTitle} tabIndex={0}>
      <table className="timetable">
        <thead><tr><th scope="col">{t.departs}</th><th scope="col">{t.route}</th><th scope="col">{t.arrives}</th></tr></thead>
        <tbody>
          {rows.map(({ d, arr }) => (
            // Jeff, Dec 5: tapping anywhere on the row opens that bus; the time stays a button for keyboards (its click bubbles here).
            <tr key={d.tripInstanceId} className={d.departs < now ? 'past tt-row' : 'tt-row'} onClick={() => onDeparture(d)}>
              <td className="tt-time"><button className="link-cell"><TimeText ctx={ctx} at={d.departs} estimated={d.estimated} /></button></td>
              <td><RouteBadge ds={ds} routeId={d.route.id} />{isTurnpikeExpress(d.route.shortName, d.pattern.headsign) && <span className="dep-sub">{routeHeadsign(d.pattern.headsign, d.route.shortName, t.gateTurnpikeExpress)}</span>}</td>
              <td>{arr ? <TimeText ctx={ctx} at={arr.at} estimated={arr.estimated} /> : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      {anyEstimated && <p className="muted small">{t.estimatedNote}</p>}
      {!list.length && <p className="muted">{t.noBusesThisDay}</p>}
    </section>
  );
}

/** The Port Authority gate answer for a departure boarding there (same answer on home and the trip screen); undefined elsewhere. */
function departureGate(ds: Dataset, dep: Departure, postings: GatePosting[]): GateAnswer | undefined {
  const boardStop = byId(ds).stops.get(dep.pattern.stopIds[dep.stopIndex] ?? '');
  if (boardStop?.terminal !== 'PABT') return undefined;
  const { minute, dayType } = gateServiceTime(ds, dep);
  return checkPrintedGate(ds, dep, gateFor(dep.tripInstanceId, dep.pattern.id, minute, dayType, ds.meta.demo ? [] : postings, ds.meta.demo ? demoUsualGates : [], ds.publishedGates, dep.pattern.variant, dep.stopIndex));
}

/**
 * Departure-row gate: a posted gate stands out. No source or age line (D113, Jeff, Dec 22, 2026); a posted gate older
 * than GATE_MAX_AGE_MS is already dropped in gateFor, and the source is named once on About & sources.
 */
const GateText = ({ t, g }: { t: Strings; g: GateAnswer }) => g.status === 'posted'
  ? <><span className="gate-posted">{t.gatePosted(g.gate, g.door)}</span>{g.printed && <span className="gate-disagree">{t.gateDisagreeRow(g.printed.gate)}</span>}</>
  : <>{gateLine(t, g)}</>;
const gateLine = (t: Strings, g: GateAnswer) =>
  g.status === 'posted' ? `${t.gatePosted(g.gate, g.door)}${g.printed ? ` · ${t.gateDisagreeRow(g.printed.gate)}` : ''}`
    : g.status === 'usual' ? t.gateUsual(g.gate, g.door)
      : g.status === 'published' ? `${t.gatePublished(g.gate, g.door)} · ${t.gateRuleTag}`
        : t.gateUnknown;

export function DepartureGateCard({ ds, dep, postings, t, lang }: {
  ds: Dataset; dep: Departure; postings: GatePosting[]; t: Strings; lang: Lang;
}) {
  const gate = departureGate(ds, dep, postings);
  if (!gate) return null;
  return (
    <div className="card gate-card" data-status={gate.status}>
      <h2>{t.gateTitle}</h2>
      {gate.status === 'posted' && <><p className="gate-big">{t.gatePosted(gate.gate, gate.door)}</p>
        {gate.printed && <p className="gate-disagree-card" role="note">{t.gateDisagree(t.gatePosted(gate.gate, gate.door), t.gatePosted(gate.printed.gate, gate.printed.door))}</p>}</>}
      {gate.status === 'usual' && <><p className="gate-big">{t.gateUsual(gate.gate, gate.door)}</p><p className="muted small">{t.gateUsualNote(gate.samples)}</p></>}
      {gate.status === 'published' && <><p className="gate-big">{t.gatePublished(gate.gate, gate.door)}</p><p className="muted small">{t.gatePublishedNote(fmtYmd(gate.effective, lang))}</p></>}
      {gate.status === 'unknown' && <p className="gate-big">{t.gateUnknown}</p>}
      {!ds.meta.demo && <p className="muted small" role="note">{t.gateConstruction}</p>}
      <p className="warn small" role="note">{t.ticketWarning}</p>
      <a className="link" href="https://www.njtransit.com/app" target="_blank" rel="noreferrer">{t.buyTicket} ↗</a>
    </div>
  );
}

function DepartureDetail({ ctx, dep, leg, pastReports, busSession, lockedLive, anotherLock, lockNow, keepAwake, onKeepAwake, onLockEvent, onAdvanceDemo, onLock, onUnlock, onReturn, onRescue, onBoarding, onOpenBackup, followControls, followedGate }: {
  ctx: Ctx; dep: Departure; leg: Leg; pastReports: PastReport[]; busSession?: BusSession; lockedLive?: { state: LiveRequestState; snapshot?: LiveBusSnapshot; judgedAt?: number }; anotherLock: boolean; lockNow: number;
  keepAwake: boolean; onKeepAwake: (value: boolean) => void; onLockEvent: (event: BusSessionEvent) => void;
  onAdvanceDemo: (minutes: number) => void; onLock: () => void; onUnlock: () => void;
  onReturn: (dep: Departure, leg: Leg) => void;
  onRescue: () => void;
  onOpenBackup: (o: RescueOption) => void;
  onBoarding: () => void;
  followControls?: ReactNode;
  followedGate?: ReactNode;
}) {
  const { ds, t, stopName } = ctx;
  const times = tripStopTimes(ds, dep);
  // Search after the boarding stop: on a loop pattern the destination can also appear earlier.
  const alightIndex = dropIndex(ds, dep.pattern, leg.toStopId, dep.stopIndex + 1);
  const boardStop = ds.stops.find((s) => s.id === dep.pattern.stopIds[dep.stopIndex]);
  const scheduledArrival = arrivalAt(ds, dep, leg.toStopId);
  const alightStop = alightIndex > dep.stopIndex ? ds.stops.find((s) => s.id === dep.pattern.stopIds[alightIndex]) : undefined;
  // The printed Park/Ride note is about Parkway express (P, FP) trips only; other trips stop there as usual.
  const alightNote = alightStop?.noteId && (alightStop.noteId !== 'parkride-request' || ['P', 'FP'].includes(dep.pattern.variant ?? '')) ? t.stopNotes[alightStop.noteId] : undefined;
  const atPabt = boardStop?.terminal === 'PABT';
  const fare = boardStop && alightStop ? fareBetween(ds, dep.pattern.routeId, boardStop.id, alightStop.id) : undefined;
  // From the trip's first stop (read as printed) to where the rider gets off: a change before boarding
  // still shifts the rider's times, a change after getting off does not.
  const rideEnd = times[alightIndex > dep.stopIndex ? alightIndex : times.length - 1];
  const clockChange = rideEnd && times[0] ? clockChangeBetween(times[0].at, rideEnd.at, ctx.tz) : undefined;
  // Bus check first (Jeff, Dec 2, 2026, mock-up v2); everything else waits under "More details".
  const [more, setMore] = useState(false);
  const bc = busCheckStrings[ctx.lang];
  return (
    <section>
      <BusCheck ds={ds} dep={dep} toStopId={leg.toStopId} lang={ctx.lang} t={t} now={ctx.now} api={LIVE_API}
        routeBadge={<RouteBadge ds={ds} routeId={dep.route.id} />} place={stopName(leg.toStopId)} stopName={stopName(dep.pattern.stopIds[dep.stopIndex]!)}
        lock={busSession ? undefined : { another: anotherLock, onLock, onUnlockOther: onUnlock }} locked={!!busSession} lockedLive={lockedLive} lockedVehicleId={busSession?.lock.vehicleId}
        lockedPassed={busSession?.phase === 'passed' ? passedEvidence(busSession)?.source : undefined} />
      {alightNote && <p className="warn small" role="note">{alightNote}</p>}
      {ds.meta.transcribed && isNjtHoliday(dep.serviceDate) && <p className="warn small" role="note">{t.holidayOn}</p>}
      {clockChange && <p className="warn small" role="note">{clockChange === 'back' ? t.clockBackTrip : t.clockAheadTrip}</p>}
      {busSession && <BusLockPanel ds={ds} session={busSession} alightIndex={alightIndex} now={lockNow} t={t} lang={ctx.lang}
        keepAwake={keepAwake} onKeepAwake={onKeepAwake} onEvent={onLockEvent} onAdvanceDemo={onAdvanceDemo} onUnlock={onUnlock}
        gateLine={followedGate} gateText={(o) => { const g = departureGate(ds, o.dep, ctx.gates); return g && gateLine(t, g); }}
        badge={(routeId) => <RouteBadge ds={ds} routeId={routeId} />} onOpenBackup={onOpenBackup} onAlternatives={onRescue} followControls={followControls} />}
      <button type="button" className="bus-check-more" aria-expanded={more} aria-controls="departure-more" onClick={() => setMore(!more)}>{more ? bc.less : bc.more}</button>
      {more && <div id="departure-more">
      {/* A printed timetable gives no sign text, so a transcribed dataset's headsign is Dale's own route-and-destination label, not what the sign reads. */}
      <div className="sign" aria-label={`${ds.meta.transcribed ? t.routeAndDirection : t.checkSign}: ${routeHeadsign(dep.pattern.headsign, dep.route.shortName, t.gateTurnpikeExpress)}`}>
        <span className="sign-label">{ds.meta.transcribed ? t.routeAndDirection : t.checkSign}</span>
        <span className="sign-led">{routeHeadsign(dep.pattern.headsign, dep.route.shortName, t.gateTurnpikeExpress)}</span>
      </div>
      {dep.pattern.variant && t.variantNotes[dep.pattern.variant] && <p className="muted small">{t.variantNotes[dep.pattern.variant]}</p>}
      {boardStop?.noteId && t.stopNotes[boardStop.noteId] && <p className="muted small" role="note">{t.stopNotes[boardStop.noteId]}</p>}
      {(() => {
        // Past rides only: today's ride (this lock) is shown in the panel, not here.
        const summary = summarize(ds, pastReports, dep, busSession?.id);
        return summary && <PastReports summary={summary} dayType={historyDayType(dep.serviceDate)} t={t} fmtDate={(d) => fmtYmd(d, ctx.lang)} />;
      })()}
      {busSession && busSession.departure.stopIndex !== null && <HowSure ds={ds} dep={{ ...busSession.departure, stopIndex: busSession.departure.stopIndex }} lang={ctx.lang} api={LIVE_API}
        toStopId={leg.toStopId} place={stopName(leg.toStopId)} />}
      <button className="boarding-open" onClick={onBoarding}>{t.boarding.open}</button>
      <div className="card trip-ticket">
        <p className="trip-ticket-label">{t.tripCard}</p>
        <div className="row-between">
          <div><span className="muted">{t.departs}</span><div className="big-time"><TimeText ctx={ctx} at={dep.departs} estimated={dep.estimated} /></div></div>
          {alightIndex > dep.stopIndex && (
            scheduledArrival && <div className="right"><span className="muted">{t.arrivesLabel}</span><div className="big-time"><TimeText ctx={ctx} at={scheduledArrival.at} estimated={scheduledArrival.estimated} /></div></div>
          )}
        </div>
        {(dep.estimated || (alightIndex > dep.stopIndex && times[alightIndex]?.estimated)) && <p className="muted small">{t.estimatedNote}</p>}
      </div>

      <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={dep.pattern.stopIds[dep.stopIndex]!} direction={dep.pattern.directionId} routeIds={[dep.route.id]} lang={ctx.lang} now={ctx.now} api={LIVE_API} />

      <LastReturnCard ds={ds} outbound={dep} toStopId={leg.toStopId} t={t} lang={ctx.lang} now={ctx.now} onOpen={onReturn} />
      {/* Heading out of New York is heading home; into New York it is just "other buses there". */}
      {!(busSession && offerAlternatives(busSession, lockNow)) && <button className="ghost rescue-open" onClick={onRescue}>{ds.stops.find((s) => s.id === leg.toStopId)?.terminal ? t.rescue.otherWays : t.rescue.title}</button>}

      {fare && ds.publishedFares && (
        <div className="card fare-card">
          <h2>{t.fareTitle} · {t.fareZones(fare.zones.min, fare.zones.max)}</h2>
          <div className="row-between"><span>{t.fareAdult}</span><strong>{money(fare.adult)}</strong></div>
          <div className="row-between"><span>{t.fareReduced}</span><strong>{money(fare.reduced)}</strong></div>
          {fare.zones.min !== fare.zones.max && <p className="warn small" role="note">{ds.publishedFares.matched ? t.fareBoundaryMatched : t.fareBoundary}</p>}
          <p className={atPabt ? 'warn small' : 'small'}>{atPabt ? t.fareAtPabt : t.fareCash}</p>
          <p className="muted small">{t.fareNote(fmtYmd(ds.publishedFares.effective, ctx.lang))}{ds.publishedFares.matched ? ` ${t.fareMatched}` : ''}{ds.publishedFares.checked ? ` ${t.fareChecked(fmtYmd(ds.publishedFares.checked.date, ctx.lang))}` : ''}</p>
        </div>
      )}

      <DepartureGateCard ds={ds} dep={dep} postings={ctx.gates} t={t} lang={ctx.lang} />

      <TicketGuide t={t} defaultOpen={atPabt} />

      <h2>{t.stops}</h2>
      <ol className="stop-list">
        {dep.pattern.stopIds.map((id, i) => (
          <li key={`${id}-${i}`} data-role={i === dep.stopIndex ? 'board' : i === alightIndex ? 'alight' : i < dep.stopIndex ? 'before' : undefined}>
            <span className="stop-time"><TimeText ctx={ctx} at={times[i]!.at} estimated={times[i]!.estimated} /></span>
            <span className="stop-name">{stopName(id)}</span>
            {i === dep.stopIndex && <span className="tag">{t.boardHere}</span>}
            {i === alightIndex && <span className="tag tag-alight">{t.getOffHere}</span>}
          </li>
        ))}
      </ol>
      {times.some((x) => x.estimated) && <p className="muted small">{t.estimatedNote}</p>}
      </div>}
    </section>
  );
}

function SettingsScreen({ t, settings, setSettings, onGuide, onAbout }: {
  t: Strings; settings: Settings; setSettings: (s: Settings) => void; onGuide: () => void; onAbout: () => void;
}) {
  const opt = <K extends keyof Settings>(k: K, v: Settings[K], label: string) => (
    <button className="chip" aria-pressed={settings[k] === v} onClick={() => setSettings({ ...settings, [k]: v })}>{label}</button>
  );
  return (
    <section>
      <h1>{t.settings}</h1>
      <h2>{t.lockedAlerts.settingsHeading}</h2>
      <p className="small muted">{t.lockedAlerts.settingsNote}</p>
      <LockedAlertsSetting t={t} />
      {SPANISH_ON && <>
        <h2>{t.language}</h2>
        <div className="choice-list">{opt('lang', 'en', 'English')}{opt('lang', 'es', 'Español')}</div>
        <h2>{t.bilingualButtons.title}</h2>
        <div className="choice-list" role="group" aria-label={t.bilingualButtons.title}>{opt('bilingualButtons', false, t.bilingualButtons.off)}{opt('bilingualButtons', true, t.bilingualButtons.on)}</div>
        <p className="small muted">{t.bilingualButtons.note}</p>
      </>}
      <h2>{t.slogans.title}</h2>
      <div className="choice-list" role="group" aria-label={t.slogans.title}>{opt('rotateSlogans', false, t.slogans.fixed)}{opt('rotateSlogans', true, t.slogans.rotate)}</div>
      <p className="small muted">{t.slogans.note}</p>
      <HomePhotoSettings t={t} />
      <label className="lock-toggle"><input type="checkbox" checked={settings.liveMotion} onChange={e => setSettings({ ...settings, liveMotion: e.currentTarget.checked })} />{t.live.motion}</label>
      <p className="small muted">{t.live.motionNote}</p>
      <h2>{t.departuresShown}</h2>
      <div className="choice-list">{opt('count', 3, '3')}{opt('count', 5, '5')}</div>
      <section aria-labelledby="first-ride-title">
        <h2 id="first-ride-title">{t.dash.firstRide}</h2>
        <p><button className="ghost" onClick={onGuide}>{t.guideOpen}</button></p>
        <TourGuide t={t} lang={settings.lang} />
      </section>
      <button type="button" className="tab-row" onClick={onAbout}><span>{t.aboutSources}</span><ArrowRight /></button>
    </section>
  );
}

function SourceFooter({ t, demo, note, onAbout }: { t: Strings; demo?: boolean; note?: string; onAbout: () => void }) {
  return <footer className="foot">
    <span>{note ?? (demo ? t.footerDemo : t.footerData)}</span>{' '}
    <button type="button" className="link" onClick={onAbout}>{t.aboutSources} <span aria-hidden="true">›</span></button>
  </footer>;
}

function UnavailableScheduleAbout({ t, lang }: { t: Strings; lang: Lang }) {
  const tz = 'America/New_York', now = useNow(tz);
  const [historyCount, setHistoryCount] = useState(() => loadHistory(store, Date.now()).length);
  return <AboutSources t={t} lang={lang} tz={tz} now={now} historyCount={historyCount}
    onClearHistory={() => { const ok = clearHistory(store, savedSessions(rawStore), Date.now() + serverOffset()); if (ok) setHistoryCount(0); return ok; }} />;
}

function AboutSources({ ds, t, lang, tz, now, historyCount, onClearHistory }: {
  ds?: Dataset; t: Strings; lang: Lang; tz: string; now: number; historyCount: number; onClearHistory: () => boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const [confirmClear, setConfirmClear] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [clearFailed, setClearFailed] = useState(false);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const [focusAfter, setFocusAfter] = useState<'heading' | 'clear' | undefined>();
  useEffect(() => {
    if (focusAfter === 'heading') historyHeading.current?.focus();
    if (focusAfter === 'clear') clearButton.current?.focus();
    if (focusAfter) setFocusAfter(undefined);
  }, [focusAfter]);
  const [showData, setShowData] = useState(false);
  return (
    <section className="card about-sources">
      <h1 ref={heading} tabIndex={-1}>{t.aboutSources}</h1>
      <p>{t.notAffiliated}</p>
      <p>{ds ? dataNotice(ds, t) : t.notRealTime}</p>
      {!ds?.meta.demo && liveMode && <><h2>{t.selection.about}</h2><p>{t.live.intro}</p><p>{t.live.privacy}</p><p>{t.live.limits}</p></>}
      {!ds?.meta.demo && (liveMode || LIVE_API) && <a className="link" href={sourceHref(!liveMode)}>{liveMode ? t.live.backup : t.live.open}</a>}
      <h2>{t.dataSource}</h2>
      {NY_NOW && <p className="small">{t.nyNow.privacy}</p>}
      {LIVE_API && !ds?.meta.demo && <p className="small">{t.chargePrivacy}</p>}
      {LIVE_API && !ds?.meta.demo && <p className="small">{t.mapGoogle.up}{' '}<a className="link" href="https://maps.google.com/help/terms_maps/" rel="noreferrer">{t.mapGoogle.terms}</a>{' '}{t.mapGoogle.and}{' '}
        <a className="link" href="https://policies.google.com/privacy" rel="noreferrer">{t.mapGoogle.privacy}</a>. {t.mapGoogle.photos}</p>}
      {CONTACT_EMAIL && <p className="small">{t.nyNow.contact}{' '}<a className="link" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></p>}
      {ds?.meta.realtime && <p className="small">{t.live.source}</p>}
      {ds && <p className="small">{ds.meta.source} · {ds.meta.feedVersion}</p>}
      {ds?.meta.transcribed && <p className="small">{t.transcribedBanner(fmtYmd(ds.meta.transcribed.issued, lang))}</p>}
      {ds?.meta.stopCities && <p className="small">{ds.meta.stopCities.state === 'verified' ? <>{t.selection.citySource} {new Intl.DateTimeFormat(lang, { timeZone: tz, dateStyle: 'medium' }).format(new Date(ds.meta.stopCities.retrievedAt))}</> : t.selection.cityUnavailable}</p>}
      <h2 tabIndex={-1} ref={historyHeading}>{t.history.settingsTitle}</h2>
      <p className="small">{t.history.count(historyCount)}</p>
      {historyCount > 0 && (confirmClear
        ? <div className="edit-row" role="group" aria-label={t.history.confirm}>
          <span className="small">{t.history.confirm}</span>
          <button className="danger" autoFocus onClick={() => { const ok = onClearHistory(); setConfirmClear(false); setCleared(ok); setClearFailed(!ok); setFocusAfter('heading'); }}>{t.history.yes}</button>
          <button className="ghost" onClick={() => { setConfirmClear(false); setFocusAfter('clear'); }}>{t.history.no}</button>
        </div>
        : <button ref={clearButton} className="ghost" onClick={() => { setCleared(false); setConfirmClear(true); }}>{t.history.clear}</button>)}
      <p className="small" role="status">{clearFailed ? t.confidence.clearFailed : cleared ? t.history.cleared : ''}</p>
      <h2>{t.about}</h2>
      <p className="small version-line">{versionLine(t, lang, tz)}</p>
      <p className="small"><a className="link" href={`${import.meta.env.BASE_URL}licenses.txt`}>{t.licenses}</a></p>
      {/* The Stats tab has this page; here it stays only for when no schedule loads and there are no tabs. */}
      {!ds && LIVE_API && <button className="ghost data-toggle" aria-expanded={showData} onClick={() => setShowData(v => !v)}>{t.seeRecorded}</button>}
      {showData && LIVE_API && <LazyScreen t={t}><DataUsage api={LIVE_API} lang={lang} tz={tz} /></LazyScreen>}
    </section>
  );
}
