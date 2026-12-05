import { NyNow } from './NyNow';
import { njLeavesDay, njTonightRows, njTonightShown } from '../domain/njTonight';
import { nyNowWallTime } from '../domain/nyNow';
import { NJ_TONIGHT_DRIVE, NJ_TONIGHT_TARGET_STOP } from '../data/njTonight';
import { DataUsage } from './DataUsage';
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
import { SignText } from './SignText';
import { useFitWords } from './useFitWords';
import { DepartureTimes } from './DepartureTimes';
import { versionPill } from './versionPill';
import { ARRIVAL_KEY, observedDestinationArrival, readLastArrival, saveLastArrival } from '../domain/destinationArrival';
import { ArrivalResult } from './DestinationArrival';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { demoDataset, demoUsualGates } from '../data/demo';
import { parseDataset } from '../domain/dataset';
import { checkDirection, destinationsFrom, hasStopLocations, searchStops } from '../domain/direction';
import { addFavorite, favoriteLeg, isGeneratedFavoriteLabel, loadFavorites, moveFavorite, removeFavorite, renameFavorite, saveFavorites, setLeavePlan, type Favorite } from '../domain/favorites';
import { ARRIVE_BY_WINDOW_MS, arriveByDeadline, arriveByPick, canWalkTo, earliestArrival, leaveAdvice, MAX_CUSHION_MIN, MAX_WALK_MIN, type LeaveOption, type LeavePlan } from '../domain/leaveBy';
import { nextExpress } from '../domain/nextExpress';
import { fareBetween } from '../domain/fare';
import { alightableIndex, dropIndex, samePlace } from '../domain/place';
import { gateFor, type GateAnswer, type GatePosting } from '../domain/gate';
import { isNjtHoliday } from '../domain/holidays';
import { createBusSession, reduceBusSession, type BusSession, type BusSessionEvent } from '../domain/busLock';
import { forgetLock, loadLock, saveLock, type SavedLock } from '../domain/lockStore';
import { clearHistory, pruneHistory, recordSession, summarize, type PastReport } from '../domain/reportHistory';
import { departuresOn, nextDepartures, tripArrivalAt, tripStopTimes } from '../domain/schedule';
import { addDays, clockChangeBetween, formatTime12, localYmd, weekdayIndex, zonedWallTime } from '../domain/time';
import type { Dataset, Departure, Stop } from '../domain/types';
import type { RescueOption } from '../domain/rescue';
import { strings, type Lang, type Strings } from './i18n';
import { BoardingCheck } from './BoardingCheck';
import { boardingInfo, destinationGroups } from '../domain/stopInfo';
import { StopChoice } from './StopChoice';
import { StopSign } from './StopSign';
import { TourGuide } from './TourGuide';
import { NearMe } from './NearMe';
import { ArrowRight, BetaPill, GpsSign, BusIcon, RescueIcon, DirectionPanel, FilterIcon, Pin, GuidanceBanner, MinutesTile, StatusPill, TabBar, type DirectionChoice, type Tab } from './Dashboard';
import { HomeConnection } from './HomeConnection';
import { stopLabel } from './StripMap';
import type { VehicleObservation } from '../domain/lock';
import { Rescue } from './Rescue';
import { PennGuide, useJourneyChecklist, type JourneyModel } from './PennGuide';
import { TravelModeSelector } from './TravelModeSelector';
import { RiderGuide } from './RiderGuide';
import { TicketGuide } from './TicketGuide';
import { DEFAULT_SKIN, HOUSEHOLD_LOOK, SKINS, SkinBackdrop, type Skin } from './SkinBackdrop';
import { BusLockPanel } from './BusLockPanel';
import { HowSure } from './HowSure';
import { BusCheck } from './BusCheck';
import { busCheckStrings } from './busCheckStrings';
import { EarlierBuses, EarlierBusList, type EarlierSelection } from './EarlierBuses';
import { FollowBus, FollowStops, type FollowOrigin } from './FollowBus';
import type { EarlierBus } from '../domain/earlierBuses';
import { liveApiUrl } from '../domain/liveBus';
import { loadLiveSchedule } from '../data/liveSchedule';
import { useLiveBus } from './useLiveBus';
import { LiveBusStatus } from './LiveBusStatus';
import { MyBusFallback } from './MyBusFallback';
import { useLiveGates } from './useLiveGates';
import { useLiveDepartures } from './useLiveDepartures';
import { departureEvidence, departureKey, requestFor, type DepartureEvidence } from '../domain/liveDepartures';
import { upcomingCandidates, selectUpcoming, type UpcomingSet } from '../domain/upcoming';
import { LastReturnCard } from './LastReturnCard';
import { GateGuide } from './GateGuide';
import { PastReports } from './PastReports';
import { LockedAlertsSetting } from './LockedAlertsSetting';
import { useLockedRideAlerts } from './lockedRideAlerts';

type Theme = 'system' | 'light' | 'dark';
interface Settings { lang: Lang; theme: Theme; count: 3 | 5; skin: Skin; liveMotion: boolean; bilingualButtons: boolean; rotateSlogans: boolean }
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
  | { name: 'guide' }
  | { name: 'penn'; railOnly?: boolean }
  | { name: 'boarding'; dep: Departure; leg: Leg }
  | { name: 'ny-now'; rescue: RescueScreen }
  | { name: 'nj-tonight' }
  | RescueScreen;

const rawStore = (() => { try { return window.localStorage; } catch { return undefined; } })();
const NY_NOW = import.meta.env.VITE_NY_NOW === '1';
// Tonight only (owner request, Dec 4, 2026): the red top button shows from 5 PM Dec 4 until noon Dec 5, New York time.
const NJ_TONIGHT_FROM = Date.parse('2026-12-04T22:00:00Z');
const NJ_TONIGHT_UNTIL = Date.parse('2026-12-05T17:00:00Z');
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
  setItem: (key: string, value: string) => rawStore.setItem(storageKey(key), value),
  removeItem: (key: string) => rawStore.removeItem(storageKey(key)),
} : undefined;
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
    return { bilingualButtons: s.bilingualButtons === true, rotateSlogans: s.rotateSlogans === true, lang: s.lang === 'es' ? 'es' : 'en', theme: s.theme ?? 'system', count: s.count === 5 ? 5 : 3, liveMotion: s.liveMotion !== false, skin: SKINS.includes(s.skin as Skin) ? s.skin as Skin : DEFAULT_SKIN };
  } catch { return { lang: 'en', theme: 'system', count: 3, skin: DEFAULT_SKIN, liveMotion: true, bilingualButtons: false, rotateSlogans: false }; }
};

// One choice per page lifetime, shared by loading/retry/navigation mounts. No timers or visibility handlers.
const openingSettings = readSettings();
const openingSloganIndex = openingSettings.rotateSlogans ? chooseOpeningSlogan(store, strings.en.slogans.candidates.length + 1) : 0;

/** `?now=2026-11-04T07:50` pins the clock (New York wall time) for demos and tests. */
function useNow(tz: string, intervalMs = 30_000): number {
  const pinned = useMemo(() => {
    const value = new URLSearchParams(location.search).get('now') ?? '';
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value))) return Date.parse(value);
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
    return m ? zonedWallTime(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, tz) : undefined;
  }, [tz]);
  const [now, setNow] = useState(() => pinned ?? Date.now());
  useEffect(() => {
    if (pinned !== undefined) return;
    let id: ReturnType<typeof setInterval> | undefined;
    const visible = () => {
      clearInterval(id);
      document.documentElement.dataset.pageVisible = document.visibilityState === 'hidden' ? 'false' : 'true';
      if (document.visibilityState === 'hidden') return;
      setNow(Date.now());
      id = setInterval(() => setNow(Date.now()), intervalMs);
    };
    document.addEventListener('visibilitychange', visible); visible();
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', visible); };
  }, [pinned, intervalMs]);
  return pinned ?? now;
}

type DatasetState =
  | { status: 'loading' }
  | { status: 'error' }
  /** `fromCache` when the service worker answered from its saved copy; `savedAt` (ms) when it knows when that copy was saved. */
  | { status: 'ready'; ds: Dataset; fromCache?: boolean | undefined; savedAt?: number | undefined; checkedAt?: number };

/** The app gives up on a load after this long even without a service worker (first visit, slow tunnel). */
const LOAD_TIMEOUT_MS = 15_000;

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
      loadLiveSchedule(LIVE_API, ctl.signal).then((s) => { if (live) setState({ status: 'ready', ...s }); })
        .catch(() => { if (live) setState({ status: 'error' }); }).finally(() => clearTimeout(timer));
      return () => { live = false; ctl.abort(); clearTimeout(timer); };
    }
    fetch(`${import.meta.env.BASE_URL}data/corridor.json`, { signal: ctl.signal })
      .then(async (r): Promise<DatasetState> => {
        if (r.status === 404) return { status: 'ready', ds: demoDataset };
        if (!r.ok) throw new Error(String(r.status));
        const d = parseDataset(await r.json());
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
  return [state, () => setAttempt((n) => n + 1)];
}

/** Shared appearance/language preferences also apply before schedule data is available. */
function useSettings() {
  const [settings, setSettings] = useState<Settings>(readSettings);
  // Settings adopted from another tab are shown but never written back: that tab already
  // saved them, and it may have saved something newer since. Only this tab's own changes persist.
  const adopted = useRef(new WeakSet<Settings>());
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
        const next = withPending(readSettings(), prev);
        adopted.current.add(next);
        return next;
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
    try { store?.setItem('arriba.settings.v1', JSON.stringify(merged)); pending.current.clear(); } catch { /* not saved: kept as pending */ }
    adopted.current.add(merged);
    setSettings(merged);
  }, [settings]);
  useEffect(() => {
    if (!adopted.current.has(settings)) try {
      const value = JSON.stringify(settings);
      if (store?.getItem('arriba.settings.v1') !== value) store?.setItem('arriba.settings.v1', value);
    } catch { /* ignore */ }
    document.documentElement.lang = settings.lang;
    if (settings.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = settings.theme;
    document.documentElement.dataset.skin = settings.skin;
    // Household, NYC, Parkway and Turnpike share one layout (#101 part 6); each skin then sets its own colors and mark.
    document.documentElement.dataset.look = HOUSEHOLD_LOOK.includes(settings.skin) ? 'household' : settings.skin;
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
  const journey = useJourneyChecklist(sourceParams.has('demo') || (data.status === 'ready' && !!data.ds.meta.demo));
  const returning = useRef(false);
  useEffect(() => {
    if (returning.current && !guide && data.status === 'ready') {
      const target = document.querySelector<HTMLElement>('main h1, main button');
      if (target) { if (target.tagName === 'H1') target.tabIndex = -1; target.focus(); }
      returning.current = false;
    }
  }, [guide, data.status]);
  if (data.status !== 'ready' || guide) return <LoadScreen status={data.status} onRetry={retry} guide={guide}
    journey={journey} onGuide={(value) => { if (value === 'penn') journey.selectMode('train'); setGuide(value); }} onBack={() => { returning.current = true; setGuide(undefined); }} />;
  return <Main ds={data.ds} fromCache={data.fromCache} savedAt={data.savedAt} checkedAt={data.checkedAt} journey={journey} />;
}

function LoadScreen({ status, onRetry, guide, onGuide, onBack, journey }: {
  status: DatasetState['status']; onRetry: () => void; guide?: AvailableGuide;
  onGuide: (guide: AvailableGuide) => void; onBack: () => void; journey: JourneyModel;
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
      <SkinBackdrop skin={settings.skin} />
      <AppHeader rail={guide === 'penn'}>
        {guide && guide !== 'penn' && <button className="icon-btn" aria-label={t.back} onClick={onBack}>‹</button>}
        <span className="wordmark" role="img" aria-label="Dale!">DALE<span className="bang" aria-hidden="true">!</span></span>
        {guide === 'penn' && <button className="icon-btn" aria-label={t.back} onClick={onBack}>‹</button>}
        <div className="choice-list">
          <button className="chip" lang="en" aria-pressed={settings.lang === 'en'} onClick={() => setSettings({ ...settings, lang: 'en' })}>English</button>
          <button className="chip" lang="es" aria-pressed={settings.lang === 'es'} onClick={() => setSettings({ ...settings, lang: 'es' })}>Español</button>
        </div>
      </AppHeader>
      <main ref={content}>
        <TravelModeSelector mode={guide === 'penn' ? 'train' : 'bus'} t={t} trainRef={pennButton}
          onChange={(mode) => { if (mode === 'train') onGuide('penn'); else onBack(); }} />
        {liveMode && <p><a className="link" href={sourceHref(false)}>{t.live.backup}</a></p>}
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
        {guide === 'penn' && <PennGuide t={t} model={journey} railOnly />}
      </main>
    </div></BilingualButtons>
  );
}

function Main({ ds, fromCache, savedAt, checkedAt, journey }: { ds: Dataset; fromCache?: boolean | undefined; savedAt?: number | undefined; checkedAt?: number; journey: JourneyModel }) {
  const tz = ds.meta.timezone;
  const [activeLock, setActiveLock] = useState<ActiveLock | undefined>();
  const [demoAdvanceMs, setDemoAdvanceMs] = useState(0);
  const [keepAwake, setKeepAwake] = useState(true);
  // Every 10 s at least, so a leave-by countdown is never a minute optimistic for long (issue #54).
  const now = useNow(tz, activeLock ? 1000 : 10_000);
  const lockNow = now + (ds.meta.demo ? demoAdvanceMs : 0);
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
  const [stack, setStack] = useState<Screen[]>([{ name: 'home' }]);
  // The tonight screen's chosen leaving time lives here, so Back from a bus keeps it (CodeRabbit, PR 407).
  const [njPick, setNjPick] = useState<NjPick>({ hhmm: '', anchor: 0 });
  const screen = stack[stack.length - 1]!;
  const justLeftFocus = useRef<{ screen: Screen; index: number } | undefined>(undefined);
  useEffect(() => {
    const target = justLeftFocus.current;
    if (target?.screen === screen) {
      document.querySelectorAll<HTMLButtonElement>('.just-left')[target.index]?.focus({ preventScroll: true });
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
  const setScreen = (s: Screen) => setStack((st) => {
    if (s.name === 'home') return [s];
    const top = st[st.length - 1]!;
    // Tapping Settings (or search, or the guide) again while already there does not stack copies.
    if (top.name === s.name && ['settings', 'search', 'guide', 'penn', 'schedules', 'gates'].includes(s.name)) return st;
    // Keep the history short, but never drop home at the bottom: Back must always lead home.
    return st.length >= 20 ? [st[0]!, ...st.slice(2), s] : [...st, s];
  });
  const back = () => setStack((st) => (st.length > 1 ? st.slice(0, -1) : st));
  // The bottom tab bar (#101): one navigation for every style. A tab opens its screen like the old buttons did,
  // so Back still returns to the screen the rider came from (Dashboard always starts over at home).
  const activeTab: Tab | undefined = screen.name === 'home' ? 'dashboard'
    : screen.name === 'schedules' || screen.name === 'timetable' || (screen.name === 'penn' && screen.railOnly) ? 'schedules'
    : screen.name === 'search' || screen.name === 'commute' ? 'routes' : screen.name === 'gates' ? 'gates' : screen.name === 'settings' ? 'household' : undefined;
  const openTab = (tab: Tab) => {
    if (tab === 'dashboard') { setScreen({ name: 'home' }); return; }
    const next: Screen = tab === 'schedules' ? { name: 'schedules' } : tab === 'routes' ? { name: 'search' } : tab === 'gates' ? { name: 'gates' } : { name: 'settings' };
    setScreen(next);
  };
  /** Update the current screen's entry (for example the timetable's chosen day) without adding history. */
  const updateTop = (s: Screen) => setStack((st) => [...st.slice(0, -1), s]);
  // The phone's or browser's own Back steps back inside Dale instead of leaving it mid-ride. Only a
  // marker goes into the browser history; no stop, trip or location is put in the URL or state.
  const depth = useRef(stack.length);
  depth.current = stack.length;
  // Our own history.back() (consuming the marker on the way home) must not pop a screen the rider
  // opens before its popstate arrives.
  const ownPop = useRef(false);
  useEffect(() => {
    if (stack.length > 1 && !history.state?.dale) history.pushState({ dale: true }, '');
    if (stack.length === 1 && history.state?.dale) { ownPop.current = true; history.back(); }
  }, [stack.length]);
  useEffect(() => {
    const onPop = () => {
      if (ownPop.current) { ownPop.current = false; if (depth.current > 1 && !history.state?.dale) history.pushState({ dale: true }, ''); return; }
      if (depth.current > 1) back();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [reversedIds, setReversedIds] = useState<Set<string>>(() => new Set());
  const toggleReversed = (id: string) => setReversedIds((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const t = strings[settings.lang];

  // Offer a lock saved before the app was closed; keep the current lock saved on this phone as it changes.
  useEffect(() => { setResumable(loadLock<Leg>(store, ds, now)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // An offer left on screen expires like a saved lock does (and is cleared from the phone then).
  useEffect(() => { if (resumable && !loadLock<Leg>(store, ds, now)) setResumable(undefined); }, [now]); // eslint-disable-line react-hooks/exhaustive-deps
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
  const [lastArrival, setLastArrival] = useState(() => ds.meta.demo ? undefined : readLastArrival(store, Date.now()));
  const savedArrival = useRef('');
  // Runs after the complete feed packet (including cancellations/skips) has updated the session.
  useEffect(() => {
    setActiveLock(current => {
      if (!current || current.session.phase === 'following') return current;
      const index = dropIndex(ds, current.dep.pattern, current.leg.toStopId, current.dep.stopIndex + 1);
      const arrival = observedDestinationArrival(ds, current.session, index, lockNow);
      return arrival ? { ...current, session: reduceBusSession(current.session, { type: 'destination_arrival', arrival, now: lockNow }) } : current;
    });
  }, [activeLock?.session, lockNow, ds]);
  useEffect(() => {
    const value = activeLock?.session.destinationArrival;
    if (!value || ds.meta.demo) return;
    const key = `${value.tripInstanceId}/${value.stopId}/${value.at}`;
    if (savedArrival.current === key) return;
    savedArrival.current = key; if (saveLastArrival(store, value)) setLastArrival(value);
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
  const [pastReports, setPastReports] = useState<PastReport[]>(() => pruneHistory(store, Date.now()));
  useEffect(() => {
    if (!activeLock || ds.meta.demo) return;
    setPastReports((h) => { const next = recordSession(store, ds, activeLock.session, lockNow); return next.length === h.length ? h : next; });
  }, [activeLock?.session.reports]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => saveFavorites(store, favorites), [favorites]);


  // Never show a stop's internal code: a stop this dataset doesn't have reads as "a stop not in this schedule".
  const stopName = (id: string) => ds.stops.find((s) => s.id === id)?.name ?? t.unknownStop;
  const hasPabt = (id: string) => ds.stops.some(s => s.id === id && s.terminal === 'PABT');
  const hasGateDepartures = (leg: Leg | undefined) => !!leg && hasPabt(leg.fromStopId) && nextDepartures(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds }, now, 1).length > 0;
  const gateDemand = useMemo(() => screen.name === 'home' ? favorites.some(f => hasGateDepartures(legFor(ds, f, reversedIds.has(f.id))))
    : screen.name === 'gates' ? favorites.some(f => [false, true].some(rev => hasGateDepartures(legFor(ds, f, rev))))
      : screen.name === 'departure' || screen.name === 'boarding' ? hasPabt(screen.dep.pattern.stopIds[screen.dep.stopIndex]!)
        : screen.name === 'rescue' ? hasPabt(screen.fromStopId)
          // Every tonight row leaves Port Authority, so the page asks for posted gates too.
          : screen.name === 'nj-tonight', [screen, favorites, reversedIds, ds, now]);
  const liveGatePostings = useLiveGates(ds, LIVE_API, gateDemand);
  const openEarlier: Ctx['openEarlier'] = (selection, button) => {
    justLeftFocus.current = { screen, index: Array.from(document.querySelectorAll('.just-left')).indexOf(button) };
    setScreen({ name: 'earlier', selection });
  };
  // startFollowing is declared below; the arrow only runs on a click, after it exists.
  const ctx: Ctx = { ds, tz, now, t, lang: settings.lang, stopName, fromCache, savedAt, gates: liveGatePostings, openEarlier,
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
      const session = reduceBusSession(current.session, { type: 'choose_stop', departure: dep, now: lockNow });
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
    lang: settings.lang, now: lockNow, live: liveBus, toStopId: activeLock.leg.toStopId, onChooseStop: chooseStop };

  const toolbar = <div className="home-toolbar"><TravelModeSelector
    mode={screen.name === 'penn' ? 'train' : 'bus'} t={t} onChange={(mode) => {
      if (mode === 'train') { journey.selectMode('train'); setScreen({ name: 'penn', railOnly: true }); }
      else if (screen.name === 'penn') back();
    }} /><button className="find-stop" onClick={() => setScreen({ name: 'search' })}><ButtonLabel translate={other => other.findStop}>{t.findStop}</ButtonLabel></button></div>;

  return (
    <BilingualButtons enabled={settings.bilingualButtons} lang={settings.lang}><div className={`app${settings.bilingualButtons ? ' bilingual-buttons' : ''}`}>
      <SkinBackdrop skin={settings.skin} />
      <AppHeader rail={screen.name === 'penn'}>
        {screen.name !== 'home' && screen.name !== 'penn' && <button className="icon-btn" onClick={back} aria-label={t.back}>‹</button>}
        {/* #113: the Dale wordmark stays visible on every screen, beside Back where there is one. */}
        <span className="wordmark" role="img" aria-label="Dale!">DALE<span className="bang" aria-hidden="true">!</span></span>
        {/* Owner request 2026-11-11: the slogan fills the space beside the wordmark; the build stamp stays up top, small. */}
        <span className="top-version" title={versionLine(t, settings.lang, tz)}><span className="top-slogan">{openingSloganIndex === 0 ? t.appTagline : t.slogans.candidates[openingSloganIndex - 1] ?? t.appTagline}</span><span className="top-stamp"><span className="sr-only">{t.versionLabel} </span>{(() => { const [v, when] = versionShort(settings.lang, tz); return <><span className="nowrap">{v}</span>{when && <> <span className="nowrap">· {when}</span></>}</>; })()}</span></span>
        {/* Trailing controls wrap as one group, so settings never ends up alone on a row. */}
        <span className="top-actions">
          {screen.name === 'penn' ? (
            <button className="icon-btn" onClick={back} aria-label={t.back}>‹</button>
          ) : null}
          {/* The Household mock-up's Beta pill; the other styles keep their own header with the build stamp. */}
          {settings.skin === 'household' && (screen.name === 'home' || screen.name === 'penn') && <BetaPill label={versionPill(settings.lang, tz)} title={versionLine(t, settings.lang, tz)} />}
        </span>
      </AppHeader>
      {SIM_GPS && <div className="sim-gps" role="note" aria-label={t.gpsSimulated}><GpsSign /> <span aria-hidden="true">{t.gpsSimulated.split(" ")[1]}</span></div>}
      {ds.meta.demo && <div className="demo-banner" role="note">{t.demoBanner}{demoInAddress() && <> <a className="link demo-leave" href={leaveDemoHref()}>{t.leaveDemo}</a></>}</div>}
      <FeedStatus ctx={ctx} />
      {ds.meta.transcribed && isNjtHoliday(localYmd(now, tz)) && <p className="status-line" data-level="warn" role="note">{t.holidayToday}</p>}
      <main>
        {screen.name === 'home' && now >= NJ_TONIGHT_FROM && now < NJ_TONIGHT_UNTIL && <button className="nj-tonight-go" onClick={() => setScreen({ name: 'nj-tonight' })}>{t.njTonight.button}</button>}
        {((screen.name === 'home' && !favorites.length) || (screen.name === 'penn' && screen.railOnly)) && toolbar}
        {resumable && !activeLock && <aside className="lock-return" role="note">
          <p>{t.busLock.resumePrompt(formatTime12(resumable.dep.departs, tz, settings.lang), routeLabel(resumable.dep.route.shortName, t.gateTurnpikeExpress), stopName(resumable.dep.pattern.stopIds[resumable.dep.stopIndex]!))}</p>
          <div className="row-between">
            <button className="primary" onClick={() => { setActiveLock({ dep: resumable.dep, leg: resumable.leg, session: resumable.session }); setScreen({ name: 'departure', dep: resumable.dep, leg: resumable.leg }); setResumable(undefined); }}>{t.busLock.resumeYes}</button>
            <button onClick={() => { forgetLock(store); setResumable(undefined); }}>{t.busLock.resumeNo}</button>
          </div>
        </aside>}
        {activeLock && !lockOnScreen && !followOnScreen && <aside className="lock-return">
          <button className="primary wide" onClick={() => setScreen(following
            ? { name: 'locked-trip', sessionId: activeLock.session.id, dep: activeLock.dep, leg: activeLock.leg } : { name: 'departure', dep: activeLock.dep, leg: activeLock.leg })}>
            {following ? t.earlierBuses.viewBus : `${t.busLock.resume} · ${routeLabel(activeLock.dep.route.shortName, t.gateTurnpikeExpress)} · ${formatTime12(activeLock.dep.departs, tz, settings.lang)}`}
          </button>
        </aside>}
        {liveBus && activeLock && lockOnScreen && <LiveBusStatus ds={ds} state={liveBus.state} hasStopChanges={!!activeLock.session.stopChanges?.indices.length} skippedKnown={activeLock.session.stopChanges?.indices.includes(activeLock.dep.stopIndex)} lockStatus={activeLock.session.lock.status} lockVehicleId={activeLock.session.lock.vehicleId} snapshot={liveBus.snapshot} dep={activeLock.dep} now={lockNow} t={t} lang={settings.lang} tz={tz} />}
        {screen.name === 'penn' && <PennGuide t={t} demo={ds.meta.demo} model={journey} railOnly={screen.railOnly} api={LIVE_API} lang={settings.lang} now={now} />}
        {screen.name === 'home' && (
          <Home ctx={ctx} favorites={favorites} count={settings.count} setFavorites={setFavorites} reversedIds={reversedIds} toggleReversed={toggleReversed}
            printedCommutes={moveDone ? [] : printedCommutes} onFind={() => setScreen({ name: 'search' })} onMoveDone={finishMove}
            onGuide={() => setScreen({ name: 'guide' })}
            onChoose={(favoriteId, reversed, end, level) => { pickerFocus.current = { favoriteId, end, level }; setScreen({ name: 'commute', favoriteId, reversed, end, level }); }}
            onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })}
            onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })}
            onLocation={hasStopLocations(ds) ? () => setScreen({ name: 'search', nearMe: true }) : undefined}
            onRescue={(leg, label, usualRouteId) => {
              const rescue: RescueScreen = { name: 'rescue', fromStopId: leg.fromStopId, homeStopId: leg.toStopId, label, ...(usualRouteId ? { usualRouteId } : {}) };
              setScreen(NY_NOW && hasStopLocations(ds) && hasPabt(leg.toStopId) ? { name: 'ny-now', rescue } : rescue);
            }} />
        )}
        {screen.name === 'home' && <CommuteChanges {...commuteChanges} favorites={favorites} t={t} lang={settings.lang} tz={tz}
          ds={ds} now={now} reversedIds={reversedIds} checkedAt={checkedAt} fromCache={fromCache} savedAt={savedAt}
          onTimetable={selection => setScreen({ name: 'timetable', leg: selection, title: `${stopName(selection.fromStopId)} → ${stopName(selection.toStopId)}`, date: selection.date })}
          onReselect={(favorite, reversed) => setScreen({ name: 'commute', favoriteId: favorite.id, reversed, end: 'from', level: 'stop' })} />}
        {screen.name === 'home' && favorites.length > 0 && toolbar}
        {screen.name === 'home' && lastArrival && <details className="card last-arrival">
          <summary>{t.arrival.last}</summary><ArrivalResult value={lastArrival} t={t} lang={settings.lang} tz={tz} />
          <button type="button" onClick={() => { saveLastArrival(store, undefined); setLastArrival(undefined); }}>{t.arrival.dismiss}</button>
        </details>}
        {screen.name === 'home' && !ds.meta.demo && (liveMode || LIVE_API) && <details className="card live-mode">
          <summary>{t.selection.about}</summary>
          {liveMode && <><p>{t.live.intro}</p><p className="small">{t.live.privacy}</p><p className="small">{t.live.limits}</p></>}
          <a className="link" href={sourceHref(!liveMode)}>{liveMode ? t.live.backup : t.live.open}</a>
        </details>}
        {screen.name === 'search' && <>
          {!screen.nearMe && favorites[0] && <RoutesStop ctx={ctx} fav={favorites[0]} reversed={reversedIds.has(favorites[0].id)} count={settings.count} onReverse={() => toggleReversed(favorites[0]!.id)}
            onChangeStop={() => { const f = favorites[0]!; const reversed = reversedIds.has(f.id); pickerFocus.current = { favoriteId: f.id, end: 'from', level: 'stop' }; setScreen({ name: 'commute', favoriteId: f.id, reversed, end: 'from', level: 'stop' }); }}
            onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })} onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })}
            onGuide={() => setScreen({ name: 'guide' })} />}
          <Search ctx={ctx} nearMe={screen.nearMe} onSave={(f) => { setFavorites((l) => addFavorite(l, f)); setScreen({ name: 'home' }); }} />
        </>}
        {screen.name === 'schedules' && <SchedulesScreen ctx={ctx} favorites={favorites} onAllDay={(leg, title) => setScreen({ name: 'timetable', leg, title })}
          onTrain={() => { journey.selectMode('train'); setScreen({ name: 'penn', railOnly: true }); }} onFind={() => setScreen({ name: 'search' })} />}
        {screen.name === 'nj-tonight' && <NjTonightScreen ctx={ctx} pick={njPick} onPick={setNjPick} onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })} />}
        {screen.name === 'gates' && <GatesScreen ctx={ctx} favorites={favorites} count={settings.count} onGuide={() => setScreen({ name: 'guide' })} onDeparture={(dep, leg) => setScreen({ name: 'departure', dep, leg })} />}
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
            busSession={lockOnScreen ? activeLock?.session : undefined} anotherLock={!!activeLock && !lockOnScreen}
            followControls={lockOnScreen && followProps && ['waiting', 'passed'].includes(followProps.session.phase) ? <>
              {followProps.session.phase === 'passed' && <FollowStops {...followProps} />}
              <button type="button" className="chase-follow" onClick={justFollow}><ButtonLabel translate={other => other.earlierBuses.justFollow}>{t.earlierBuses.justFollow}</ButtonLabel></button>
            </> : undefined}
            lockNow={lockNow} keepAwake={keepAwake} onKeepAwake={setKeepAwake} onLockEvent={lockEvent}
            onAdvanceDemo={(minutes) => { if (ds.meta.demo) setDemoAdvanceMs((value) => value + minutes * 60_000); }}
            onLock={() => { if (!activeLock) { setResumable(undefined); setActiveLock({ dep: departureScreen.dep, leg: departureScreen.leg, session: createBusSession(departureScreen.dep, lockNow, undefined, ds) }); } }}
            onReturn={(dep, leg) => setScreen({ name: 'departure', dep, leg })}
            onPenn={() => setScreen({ name: 'penn' })}
            onBoarding={() => setScreen({ name: 'boarding', dep: departureScreen.dep, leg: departureScreen.leg })}
            onOpenBackup={(o) => setScreen({ name: 'departure', dep: o.dep, leg: { fromStopId: o.boardStopId, toStopId: o.alightStopId, routeIds: [] } })}
            onRescue={() => setScreen({ name: 'rescue', fromStopId: departureScreen.leg.fromStopId, homeStopId: departureScreen.leg.toStopId, usualRouteId: departureScreen.dep.route.id,
              label: ds.stops.find((s) => s.id === departureScreen.leg.toStopId)?.terminal ? 'other' : 'home' })}
            onUnlock={() => {
              unlock();
              if (chaseOnScreen) updateTop({ name: 'departure', dep: departureScreen.dep, leg: departureScreen.leg });
            }} />
        )}
        {screen.name === 'settings' && <SettingsScreen ctx={ctx} settings={settings} setSettings={setSettings} onGuide={() => setScreen({ name: 'guide' })}
          historyCount={pastReports.length} onClearHistory={() => { const ok = clearHistory(store, Math.min(lockNow, Date.now())); if (ok) setPastReports([]); return ok; }} />}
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
            badge={(routeId) => <RouteBadge ds={ds} routeId={routeId} />}
            onOpen={(o) => setScreen({ name: 'departure', dep: o.dep, leg: { fromStopId: o.boardStopId, toStopId: o.alightStopId, routeIds: [] } })} />
        )}
      </main>
      <footer className="foot">
        <p>{t.notAffiliated}</p>
        <p>{dataNotice(ds, t)}</p>
        <p className="version-line">{versionLine(t, settings.lang, tz)}</p>
      </footer>
      <TabBar t={t} active={activeTab} onTab={openTab} />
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

interface Ctx { gates: GatePosting[]; ds: Dataset; tz: string; now: number; t: Strings; lang: Lang; stopName: (id: string) => string; fromCache?: boolean | undefined; savedAt?: number | undefined; openEarlier: (selection: EarlierSelection, button: HTMLButtonElement) => void;
  chaseEarlier?: ((dep: Departure, bus: EarlierBus, selection: EarlierSelection) => void) | undefined }

/** Offline state and schedule validity, so a stale or expired feed is never mistaken for "no buses". */
function FeedStatus({ ctx }: { ctx: Ctx }) {
  const { ds, t, now, tz, lang, fromCache, savedAt } = ctx;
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
  if (fromCache) {
    const line = savedAt !== undefined ? t.savedCopy(fmtYmd(localYmd(savedAt, tz), lang), formatTime12(savedAt, tz, lang)) : t.savedCopyUnknown;
    return <p className="status-line" data-level="warn" role="status">{line}</p>;
  }
  return null;
}

function RouteBadge({ ds, routeId }: { ds: Dataset; routeId: string }) {
  const r = ds.routes.find((x) => x.id === routeId);
  return <span className="route-badge" data-express={r?.shortName.endsWith('T') ? 'true' : undefined}>{r ? routeNumber(r.shortName) : '?'}</span>;
}

function minutesUntil(now: number, at: number) { return Math.round((at - now) / 60_000); }

/** "7:20 AM", or "~7:20 AM" when the time is Dale's estimate rather than one NJ Transit published; screen readers hear "estimated" instead of the "~". */
function TimeText({ ctx, at, estimated }: { ctx: Ctx; at: number; estimated: boolean }) {
  const s = formatTime12(at, ctx.tz, ctx.lang);
  if (!estimated) return <>{s}</>;
  return <><span aria-hidden="true">~</span>{s}<span className="sr-only">, {ctx.t.estimatedWord}</span></>;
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
function versionShort(lang: Lang, tz: string): [string, string] {
  const built = Date.parse(__DALE_BUILT_AT__);
  if (!Number.isFinite(built)) return [`v${__DALE_VERSION__}`, ''];
  const d = localYmd(built, tz);
  const day = lang === 'es' ? `${+d.slice(6, 8)}/${+d.slice(4, 6)}` : `${+d.slice(4, 6)}/${+d.slice(6, 8)}`;
  // Owner request 2026-11-11: "7:57 am" in lower case, and the time never splits from its am/pm.
  const time = formatTime12(built, tz, lang).replace(/ (AM|PM)$/, (_, half: string) => ` ${half.toLowerCase()}`).replace(/ /g, '\u00a0');
  return [`v${__DALE_VERSION__}`, `${day} ${time}`];
}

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
  const trip = ds.trips.find(x => x.id === d.tripId), at = trip && i > d.stopIndex ? tripArrivalAt(ds, trip, d.serviceDate, i) : undefined;
  return at === undefined ? undefined : { at, estimated: ds.meta.demo || ds.meta.transcribed ? !!trip?.estimated?.includes(i) : false };
}

function legFor(ds: Dataset, f: Favorite, reversedView: boolean): Leg | undefined {
  return favoriteLeg(ds, f, reversedView);
}

function Home({ ctx, favorites, count, setFavorites, reversedIds, toggleReversed, onGuide, onChoose, onAllDay, onDeparture, onRescue, printedCommutes = [], onFind, onMoveDone, onLocation }: {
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
    return { leg, set: leg ? upcomingCandidates(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds }, now, count) : { ahead: [], candidates: [] } };
  }), [favorites, reversedIds, ds, now, count]);
  // One browser batch/poll for all cards; the private relay still fetches NJ Transit globally once.
  const requests = models.flatMap(m => m.leg ? m.set.candidates.map(d => requestFor(ds, d, m.leg!.toStopId)) : []);
  const live = useLiveDepartures(ds, requests, LIVE_API, now);
  const distanceFor = useDepartureDistances(ds, LIVE_API, requests, live?.batch, now);
  const reports = new Map(live?.batch?.items.map(item => [departureKey(item.query), item]));
  const evidence = (d: Departure, toStopId: string): DepartureEvidence | undefined => !live ? undefined
    : live.state !== 'available' ? { kind: live.state === 'checking' ? 'checking' : 'unavailable' }
    : departureEvidence(live.batch, reports.get(departureKey(requestFor(ds, d, toStopId))), now);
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
        <TourGuide t={t} lang={ctx.lang} />
      </section>
    );
  }
  // Keyed by favorite, so a half-typed rename never carries over to a different trip after a reorder.
  const card = (f: Favorite, i: number, dash?: DashboardParts) => <FavoriteCard key={f.id} ctx={ctx} fav={f} count={count} model={models[i]!.set} liveEnabled={!!live} evidence={evidence} distance={d => distanceFor(requestFor(ds, d, models[i]!.leg!.toStopId))} editing={editing} rev={reversedIds.has(f.id)} onReverse={() => toggleReversed(f.id)} first={i === 0} last={i === favorites.length - 1}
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
      <div className="fav-primary">{card(favorites[0]!, 0, { onLocation, gps: gpsFor, guidance: <GuidanceBanner t={t} onOpen={onGuide} /> })}</div>
      {editing && <p className="sr-only">{t.edit}</p>}
      {favorites.length > 1 && <>
        <h2 className="dash-other-title">{t.dash.otherTrips}</h2>
        <ol className="fav-list">
          {favorites.slice(1).map((f, j) => <li key={f.id}>{card(f, j + 1)}</li>)}
        </ol>
      </>}
      <div className="row-between favorites-tools">
        <button className="ghost" onClick={() => setEditing((e) => !e)}>{editing ? t.done : t.edit}</button>
      </div>
      <TourGuide t={t} lang={ctx.lang} />
    </>
  );
}

// Only remove the dataset's trailing direction hint, never place names or other parentheses.
const stopPlace = (name: string): string => name.replace(/\s+\(to [^)]+\)$/i, '');

// The printed dataset explicitly uses "Town (landmark) - stop"; other sources keep their full place name.
function commutePlace(stop: Stop | undefined, name: string, printed: boolean, t: Strings, verifiedCities: boolean): { name: string; detail: string } {
  if (stop?.terminal === 'PABT') return { name: t.commuteNewYork, detail: t.commutePabt };
  const place = stopPlace(name);
  if (verifiedCities && stop?.city) return { name: stop.city, detail: place };
  const split = printed ? place.indexOf(' - ') : -1;
  if (split < 1) return { name: place, detail: '' };
  const town = place.slice(0, split);
  const landmark = /^(.+?)\s+(\([^()]+\))$/.exec(town);
  return { name: landmark?.[1] ?? town, detail: `${landmark ? `${landmark[2]} · ` : ''}${place.slice(split + 3)}` };
}

/** City and stop retain separate sign faces and the original visible/source text. */
function HighwayPlace({ place, label, end, t, onCity, onStop }: { place: { name: string; detail: string }; label: string; end: 'from' | 'to'; t: Strings; onCity?: () => void; onStop?: () => void }) {
  const city = <><span className="highway-label">{label}</span><strong className="highway-name"><SignText text={place.name} /></strong></>;
  const stop = <span className="commute-stop-name"><SignText text={place.detail} /></span>;
  return <div className="commute-place" data-end={end}>
    {onCity ? <button type="button" className="highway-sign city-control" onClick={onCity}>{city}<span className="sign-change">{t.cityPicker.changeTag}<span className="sr-only"> {t.cityPicker.changeTagFor}</span><span className="sign-change-caret" aria-hidden="true">⌄</span></span></button> : <div className="highway-sign">{city}</div>}
    {place.detail && (onStop ? <button type="button" className="commute-stop stop-control" title={t.cityPicker.stop} onClick={onStop}>{stop}</button> : <p className="commute-stop">{stop}</p>)}
  </div>;
}

/** Saved commute presentation preserves the selected direction, departure and existing trip actions. */
/** What only the dashboard (first) card gets: the near-me shortcut, the bus's GPS for the map, and the guide banner. */
interface DashboardParts { onLocation?: (() => void) | undefined; gps: (d: Departure, toStopId: string) => VehicleObservation | undefined; guidance: ReactNode }

/** The LED board's two destination lines, from the trip's own sign text and its last stop; never invented. */
function boardDestination(ds: Dataset, d: Departure, t: Strings): { main: string; sub?: string } {
  const last = ds.stops.find(s => s.id === d.pattern.stopIds[d.pattern.stopIds.length - 1]);
  const toPabt = last?.terminal === 'PABT';
  const sign = routeHeadsign(d.pattern.headsign, d.route.shortName, t.gateTurnpikeExpress);
  const prefix = routeNumber(d.route.shortName).toLowerCase() + ' ';
  const head = (sign.toLowerCase().startsWith(prefix) ? sign.slice(prefix.length) : sign).trim();
  const main = head || (toPabt ? t.commuteNewYork : stopLabel(last?.name ?? '').town);
  const sub = [toPabt ? t.dash.portAuthority : undefined, /turnpike/i.test(d.route.longName) ? t.dash.turnpike : undefined].filter(Boolean).join(' / ');
  return sub ? { main, sub } : { main };
}

// Printed timetables have no stop locations, so Get me to New York has nothing to search; Rescue stays.
const nyNowLabel = (terminal: string | undefined, t: Strings, located: boolean) =>
  NY_NOW && located && terminal === 'PABT' ? t.nyNow.entry : terminal ? t.rescue.otherWays : t.rescue.title;

function FavoriteCard({ ctx, fav, count, model, liveEnabled, evidence, distance, editing, rev, onReverse, first, last, onMove, onRemove, onRename, onLeavePlan, onAllDay, onDeparture, onRescue, onChoose, dash }: {
  ctx: Ctx; fav: Favorite; count: number; model: UpcomingSet; distance: (d: Departure) => ReportedRouteDistance | undefined; liveEnabled: boolean; evidence: (d: Departure, toStopId: string) => DepartureEvidence | undefined; editing: boolean; rev: boolean; onReverse: () => void; first: boolean; last: boolean;
  onMove: (d: -1 | 1) => void; onRemove: () => void; onRename: (s: string) => void; onLeavePlan: (p: LeavePlan | undefined) => void;
  onAllDay: (leg: Leg, title: string) => void; onDeparture: (d: Departure, leg: Leg) => void;
  onRescue: (leg: Leg, label: 'home' | 'other', usualRouteId?: string) => void;
  onChoose: (end: CommutePickEnd, level: 'city' | 'stop') => void;
  dash?: DashboardParts;
}) {
  const { ds, t, now, stopName } = ctx;
  const leg = legFor(ds, fav, rev);
  // More than the shown rows, so leave-by and arrive-by can look past them.
  const ahead: LeaveOption[] = leg ? model.ahead.map((d) => { const arrives = arrivalAt(ds, d, leg.toStopId); return arrives ? { dep: d, arrives } : { dep: d }; }) : [];
  const deps = leg && liveEnabled ? selectUpcoming(model, d => evidence(d, leg.toStopId), now, count) : ahead.slice(0, count).map(o => o.dep);
  const rows = deps.map(d => ({ d, arr: leg ? arrivalAt(ds, d, leg.toStopId) : undefined, live: leg ? evidence(d, leg.toStopId) : undefined }));
  const evidencePrefix = useId();
  const plan = fav.leave?.[rev ? 'back' : 'out'];
  const express = leg ? nextExpress(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds }, deps, now, plan?.walkMin) : undefined;
  const [planning, setPlanning] = useState(false);
  // After the form closes, focus returns to the control that opened it.
  const planButton = useRef<HTMLButtonElement>(null);
  const closedForm = useRef(false);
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
  useFitWords(places, `${origin.name}|${destination ? destination.name : ''}`, !editing && !missing);
  if (missing && !editing) {
    return (
      <article className="card fav fav-missing" data-favorite-id={fav.id} aria-label={t.savedCommute}>
        <h2>{fav.label}</h2>
        <p className="warn" role="note">{ds.meta.demo ? t.commuteNotInDemo : t.commuteNotInSchedule}</p>
        {ds.meta.demo && demoInAddress() && <a className="link" href={leaveDemoHref()}>{t.leaveDemo}</a>}
      </article>
    );
  }
  const rowItem = ({ d, arr, live }: typeof rows[number], i: number) => {
    const shown = live?.boarding?.at ?? d.departs;
    const arrivalPlace = to?.terminal === 'PABT' ? t.commutePabt : to?.name ?? t.unknownStop;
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
          {isTurnpikeExpress(d.route.shortName, d.pattern.headsign) && <span className="dep-sub">{routeHeadsign(d.pattern.headsign, d.route.shortName, t.gateTurnpikeExpress)}</span>}
          <DepartureTimes evidence={live ?? { kind: 'unavailable' }} boarding={d.departs} boardingEstimated={d.estimated} arrival={arr} destination={arrivalPlace} t={t}
            time={(at, estimated) => <><TimeText ctx={ctx} at={at} estimated={estimated} />{localYmd(at, ctx.tz) !== localYmd(now, ctx.tz) && <span className="dep-date">{fmtYmd(localYmd(at, ctx.tz), ctx.lang)}</span>}</>} />
          <RouteDistance value={distance(d)} lang={ctx.lang} now={now} />
          {!live && soonest?.index === i && <span className="tag tag-first">{t.leave.arrivesFirst(to?.terminal === 'PABT' ? t.leave.newYork : to?.city ?? '')}</span>}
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
    const arrivalPlace = to?.terminal === 'PABT' ? t.commutePabt : to?.name ?? t.unknownStop;
    const reasonId = `${evidencePrefix}-${d.tripInstanceId}`;
    const reason = live && homeArrivalReason(ctx, d, live);
    const observedAt = live?.boarding?.observedAt ?? live?.arrival?.observedAt;
    const gate = departureGate(ds, d, ctx.gates);
    const minutes = minutesUntil(now, shown), gone = live?.kind === 'cancelled' || (shown < now && !!live);
    const minText = live?.kind === 'cancelled' ? t.live.rows.cancelledShort : shown < now && live ? t.live.rows.timePassed : t.busCountdown(minutes);
    const dest = boardDestination(ds, d, t);
    return <li key={d.tripInstanceId} data-arrival-kind={live?.kind ?? 'scheduled'} data-trip-instance={d.tripInstanceId}>
      <button className={`dep dep-board ${live ? 'dep-has-live' : ''} ${i === 0 ? 'dep-next' : ''}`} data-cancelled={live?.kind === 'cancelled' || undefined} aria-describedby={live ? reasonId : undefined} onClick={() => onDeparture(d, leg!)}>
        <span className="dep-route dep-led">
          <RouteBadge ds={ds} routeId={d.route.id} />
          <span className="dep-dest"><span className="dep-dest-main">{dest.main}</span>{dest.sub && <span className="dep-dest-sub">{dest.sub}</span>}</span>
          <span className="dep-right sr-only"><span className="dep-min">{minText}</span></span>
          {!gone && (live?.gpsObservedAt !== undefined || SIM_GPS) && <GpsSign />}
        </span>
        <MinutesTile t={t} {...(gone ? {} : { minutes })} text={minText} />
        <span className="sr-only">. {live?.kind === 'live' ? t.dash.live : t.dash.scheduled}.</span>
        <span className="dep-main">
          <DepartureTimes evidence={live ?? { kind: 'unavailable' }} boarding={d.departs} boardingEstimated={d.estimated} arrival={arr} destination={arrivalPlace} t={t}
            time={(at, estimated) => <><TimeText ctx={ctx} at={at} estimated={estimated} />{localYmd(at, ctx.tz) !== localYmd(now, ctx.tz) && <span className="dep-date">{fmtYmd(localYmd(at, ctx.tz), ctx.lang)}</span>}</>} />
          <RouteDistance value={distance(d)} lang={ctx.lang} now={now} />
          {!live && soonest?.index === i && <span className="tag tag-first">{t.leave.arrivesFirst(to?.terminal === 'PABT' ? t.leave.newYork : to?.city ?? '')}</span>}
          {plan && !canWalkTo({ dep: { ...d, departs: shown } }, now, plan) && <span className="dep-toosoon">{t.leave.tooSoon}</span>}
          {gate && !(live && gate.status === 'unknown') && <span className="dep-gate" data-status={gate.status}><GateText t={t} g={gate} /></span>}
        </span>
      </button>
      {live && <EvidenceLine t={t} now={now} observedAt={observedAt} live={live} reason={reason} gateUnknown={gate?.status === 'unknown'} id={reasonId} />}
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
        <button ref={reverseButton} className="commute-reverse" aria-label={t.reverse} aria-pressed={rev} onClick={reverseTrip}>
          <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h16m-4-4 4 4-4 4M20 16H4m4-4-4 4 4 4" /></svg>
        </button>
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
    : plan && <LeaveBy ctx={ctx} plan={plan} options={ahead} onEdit={() => setPlanning(true)} editRef={planButton} />);
  const extras = <>
  {express && <p className="next-express" data-testid="next-express">
    <span>{t.nextExpress}</span><span className="express-mini">165</span><span>{t.gateTurnpikeExpress}</span>
    <span><TimeText ctx={ctx} at={express.departs} estimated={express.estimated} />
      {localYmd(express.departs, ctx.tz) !== localYmd(now, ctx.tz) && <> · {new Intl.DateTimeFormat(ctx.lang, { timeZone: ctx.tz, month: 'short', day: 'numeric' }).format(express.departs)}</>}
      {' · '}{t.inMin(minutesUntil(now, express.departs))}{' · '}{t.scheduledOnly}
    </span>
  </p>}
  {soonest && rows[soonest.index] && <p className="small leave-why">{t.leave.arrivesFirstWhy(
    routeLabel(rows[soonest.index]!.d.route.shortName, t.gateTurnpikeExpress),
    `${rows[soonest.index]!.d.estimated ? '~' : ''}${formatTime12(rows[soonest.index]!.d.departs, ctx.tz, ctx.lang)}`, soonest.laterMin, soonest.earlierMin, soonest.estimated)}</p>}
  {anyEstimated && <p className="muted small">{t.estimatedNote}</p>}
  </>;
  if (dash && !editing) {
    const d = t.dash;
    const endOf = (reversedView: boolean) => ds.stops.find(s => s.id === (legFor(ds, fav, reversedView)?.toStopId ?? (reversedView ? fav.fromStopId : fav.toStopId)));
    const outEnd = endOf(false), backEnd = endOf(true);
    const nyIsBack = outEnd?.terminal !== 'PABT' && backEnd?.terminal === 'PABT';
    const choice = (reversedView: boolean): DirectionChoice => {
      const end = reversedView ? backEnd : outEnd, ny = end?.terminal === 'PABT';
      const other = reversedView ? outEnd : backEnd;
      const label = ny ? d.toNewYork : other?.terminal === 'PABT' ? d.toNewJersey : d.toPlace(commutePlace(end, end?.name ?? t.unknownStop, !!ds.meta.transcribed, t, verifiedCities).name);
      return { key: reversedView ? 'back' : 'out', label, icon: ny ? 'ny' : 'nj', pressed: rev === reversedView, onPress: reverseTrip };
    };
    const choices = nyIsBack ? [choice(true), choice(false)] : [choice(false), choice(true)];
    const fromLabel = from?.terminal === 'PABT' ? t.commutePabt : stopPlace(stopName(fromId));
    const anyLive = rows.some(r => r.live?.kind === 'live');
    // The connection map follows the next bus that will actually carry the rider: a cancelled bus, or one that
    // skips the rider's boarding or destination stop, stays on the board but is not drawn as their connection.
    const next = rows.find(r => r.live?.kind !== 'cancelled' && r.live?.kind !== 'boarding-skipped' && r.live?.kind !== 'destination-skipped');
    return (
      <article className="card fav fav-dashboard" data-favorite-id={fav.id} aria-label={customName ? `${fav.label}: ${fullLeg}` : fullLeg}>
        <DirectionPanel t={t} choices={choices} fromLabel={fromLabel} onFrom={leg ? () => onChoose('from', 'stop') : undefined} onLocation={dash.onLocation} />
        <section className="dash-panel dash-arrivals" aria-labelledby={`${evidencePrefix}-arrivals`}>
          <div className="dash-section-head">
            <div><p className="dash-eyebrow">{d.atYourStop}</p><h2 className="dash-title" id={`${evidencePrefix}-arrivals`}>{d.nextArrivals}</h2></div>
            <StatusPill t={t} live={anyLive} />
          </div>
          {!leg ? <p className="warn" role="alert">{t.noReturnStop}</p> : legGone ? <p className="warn" role="alert">{t.returnStopGone}</p> : deps.length === 0 ? <p className="muted">{t.noMoreToday}</p>
            : <ul className="deps dep-boards">{rows.map(boardItem)}</ul>}
          {leg && !legGone && <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={leg.fromStopId} toStop={leg.toStopId} routeIds={leg.routeIds} lang={ctx.lang} now={now} api={LIVE_API} />}
          {leg && !legGone && <button type="button" className="dash-fullday" onClick={() => onAllDay(leg, title)}><BusIcon /><span>{d.fullDay}</span><ArrowRight /></button>}
          {/* "Get me home" right under the buses, not deep in Your trip where it went unnoticed (#32 step 3). */}
          {leg && to && <button type="button" className="dash-fullday dash-rescue rescue-chip" onClick={() => onRescue(leg, to.terminal ? 'other' : 'home', leg.routeIds.length === 1 ? leg.routeIds[0] : undefined)}>
            <RescueIcon /><span><ButtonLabel translate={other => nyNowLabel(to.terminal, other, hasStopLocations(ds))}>{nyNowLabel(to.terminal, t, hasStopLocations(ds))}</ButtonLabel></span><ArrowRight /></button>}
        </section>
        {leg && next && <HomeConnection ds={ds} t={t} lang={ctx.lang} now={now} dep={next.d} toStopId={leg.toStopId} gps={dash.gps(next.d, leg.toStopId)} onDetails={() => onDeparture(next.d, leg)} />}
        {dash.guidance}
        <section className="dash-panel dash-trip" aria-label={d.yourTrip}>
          <p className="dash-eyebrow">{d.yourTrip}</p>
          {header}
          {planBlock}
          {extras}
          {leg && deps.length > 0 && <p className="muted small tap-hint">{t.tapHint}</p>}
        </section>
      </article>
    );
  }
  return (
    <article className="card fav" data-favorite-id={fav.id} aria-label={customName ? `${fav.label}: ${fullLeg}` : fullLeg}>
      {header}
      {!leg && !editing ? <p className="warn" role="alert">{t.noReturnStop}</p> : editing ? (
        <div className="edit-row">
          <button onClick={() => onMove(-1)} disabled={first}>↑ {t.moveUp}</button>
          <button onClick={() => onMove(1)} disabled={last}>↓ {t.moveDown}</button>
          <button className="danger" onClick={onRemove}>{t.remove}</button>
        </div>
      ) : (
        <>
          {planBlock}
          {!leg ? null : legGone ? <p className="warn" role="alert">{t.returnStopGone}</p> : deps.length === 0 ? <p className="muted">{t.noMoreToday}</p> : (
            <ul className="deps">
              {rows.map(rowItem)}
            </ul>
          )}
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

/**
 * Routes & stops (#101 part 2), drawn to docs/design/mockups/01-routes-and-stops.jpg: the saved trip's boarding
 * stop with its town and how many routes reach the trip's end, the next scheduled buses on every one of those
 * routes, and the same connection map as Home. Scheduled times only, labeled; live times stay on Home and the trip.
 */
function RoutesStop({ ctx, fav, reversed, count, onReverse, onChangeStop, onDeparture, onAllDay, onGuide }: {
  ctx: Ctx; fav: Favorite; reversed: boolean; count: number; onReverse: () => void; onChangeStop: () => void;
  onDeparture: (d: Departure, leg: Leg) => void; onAllDay: (leg: Leg, title: string) => void; onGuide: () => void;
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
  // The saved stop's card takes focus when the tab opens, so a phone does not scroll past it to the stop search.
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  // Same two buttons as the Dashboard: which way the saved trip runs (#101 mock-up 01).
  const endOf = (rv: boolean) => ds.stops.find(s => s.id === (legFor(ds, fav, rv)?.toStopId ?? (rv ? fav.fromStopId : fav.toStopId)));
  const outEnd = endOf(false), backEnd = endOf(true);
  const choice = (rv: boolean): DirectionChoice => {
    const end = rv ? backEnd : outEnd, other = rv ? outEnd : backEnd, ny = end?.terminal === 'PABT';
    const label = ny ? d.toNewYork : other?.terminal === 'PABT' ? d.toNewJersey : d.toPlace(commutePlace(end, end?.name ?? t.unknownStop, !!ds.meta.transcribed, t, verified).name);
    return { key: rv ? 'back' : 'out', label, icon: ny ? 'ny' : 'nj', pressed: reversed === rv, onPress: onReverse };
  };
  const nyIsBack = outEnd?.terminal !== 'PABT' && backEnd?.terminal === 'PABT';
  const directions = <DirectionPanel t={t} choices={nyIsBack ? [choice(true), choice(false)] : [choice(false), choice(true)]} />;
  // A direction with no bus keeps the direction buttons while the other way still runs, so the rider can switch back.
  if (!saved) return reversed ? <>{directions}<p className="warn" role="alert">{t.noReturnStop}</p></> : null;
  if (!routeIds.length) return reversed || legFor(ds, fav, true) ? directions : null;
  const from = ds.stops.find(s => s.id === saved.fromStopId), to = ds.stops.find(s => s.id === saved.toStopId);
  const town = from?.terminal === 'PABT' ? d.portAuthority : verified && from?.city ? from.city : stopLabel(from?.name ?? '').town;
  const place = to?.terminal === 'PABT' ? t.commuteNewYork : commutePlace(to, to?.name ?? t.unknownStop, !!ds.meta.transcribed, t, verified).name;
  const shownRoutes = only && routeIds.includes(only) ? [only] : routeIds;
  const leg: Leg = { fromStopId: saved.fromStopId, toStopId: saved.toStopId, routeIds: shownRoutes };
  const deps = upcomingCandidates(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: shownRoutes }, now, count).ahead.slice(0, count);
  const next = deps[0];
  const routeName = (id: string) => routeLabel(ds.routes.find(x => x.id === id)?.shortName ?? id, t.gateTurnpikeExpress);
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
        <h3 className="dash-title">{d.nextArrivals}</h3>
        {routeIds.length > 1 && <label className="routes-filter"><span className="sr-only">{r.filter}</span><FilterIcon />
          <select value={only} onChange={e => setOnly(e.currentTarget.value)}>
            <option value="">{r.allRoutes(routeIds.length)}</option>
            {routeIds.map(id => <option key={id} value={id}>{routeName(id)}</option>)}
          </select></label>}
      </div>
      {deps.length === 0 ? <p className="muted">{t.noMoreToday}</p> : <ul className="deps dep-boards routes-boards">{deps.map(dep => {
        const dest = boardDestination(ds, dep, t), minutes = minutesUntil(now, dep.departs);
        return <li key={dep.tripInstanceId} data-trip-instance={dep.tripInstanceId}>
          <button type="button" className="dep dep-board" onClick={() => onDeparture(dep, leg)}>
            <span className="dep-route dep-led">
              <RouteBadge ds={ds} routeId={dep.route.id} />
              <span className="dep-dest"><span className="dep-dest-main">{dest.main}</span>{dest.sub && <span className="dep-dest-sub">{dest.sub}</span>}</span>
              <span className="sr-only">, <TimeText ctx={ctx} at={dep.departs} estimated={dep.estimated} />, {t.busCountdown(minutes)}</span>
            </span>
            <MinutesTile t={t} minutes={minutes} text={t.busCountdown(minutes)} />
          </button>
          <div className="routes-row-foot">
            <span className="small routes-when"><BusIcon /><span className="routes-when-text"><span><TimeText ctx={ctx} at={dep.departs} estimated={dep.estimated} />
              {localYmd(dep.departs, ctx.tz) !== localYmd(now, ctx.tz) && <> · {fmtYmd(localYmd(dep.departs, ctx.tz), ctx.lang)}</>}</span>
              <span className="muted">{r.scheduled}</span></span></span>
            <button type="button" className="routes-lock" onClick={() => onDeparture(dep, leg)}>{t.lockBus}<ArrowRight /></button>
          </div>
        </li>;
      })}</ul>}
      <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={leg.fromStopId} toStop={leg.toStopId} routeIds={shownRoutes} lang={ctx.lang} now={now} api={LIVE_API} />
      <button type="button" className="dash-fullday" onClick={() => onAllDay(leg, `${ctx.stopName(leg.fromStopId)} → ${place}`)}><BusIcon /><span>{r.fullDayFor(town)}</span><ArrowRight /></button>
    </section>
    {next && <HomeConnection ds={ds} t={t} lang={ctx.lang} now={now} dep={next} toStopId={leg.toStopId} onDetails={() => onDeparture(next, leg)} />}
    <GuidanceBanner t={t} onOpen={onGuide} />
  </>;
}

/** PABT gates tab (#101): the gate line Dale already shows for each next bus from Port Authority. Never inferred from a route. */
/** Tonight only (owner request, Dec 4, 2026): next Port Authority buses that get within 5 driving miles of one stop, earliest arrival first. */
interface NjPick { hhmm: string; anchor: number }
function NjTonightScreen({ ctx, pick, onPick, onDeparture }: { ctx: Ctx; pick: NjPick; onPick: (p: NjPick) => void; onDeparture: (d: Departure, leg: Leg) => void }) {
  const { ds, t, tz, lang, now, stopName } = ctx;
  const n = t.njTonight;
  const minute = Math.floor(now / 60_000);
  // A chosen leaving time (24-hour "HH:MM" from the time box), or '' for now. The time is pinned to a date when it is
  // picked, so a time earlier than now means tomorrow; once the clock reaches it the box clears and "Now" is pressed again.
  const { hhmm, anchor } = pick;
  const setHhmm = (v: string) => onPick({ hhmm: v, anchor: v ? now : anchor });
  const picked = hhmm ? nyNowWallTime(hhmm, anchor, tz) : undefined;
  const isPicked = picked !== undefined && picked > minute * 60_000;
  useEffect(() => { if (hhmm && !isPicked) onPick({ hhmm: '', anchor }); }, [hhmm, isPicked, anchor, onPick]);
  // A chosen time lists buses from that minute on; only "now" keeps a bus that left in the last minute. "Now" is listed
  // against the real clock (each 10-second tick), so a departed first stop is dropped before a trip that calls at two
  // terminal stops is matched to its later one.
  const from = isPicked ? picked : now;
  const all = useMemo(() => njTonightRows(ds, NJ_TONIGHT_DRIVE, from, undefined, isPicked ? 0 : 60_000), [ds, from, isPicked]);
  // Lines the rider unticked stay hidden on this phone (owner request, Dec 4, 2026).
  const [hidden, setHidden] = useState<string[]>(() => {
    try { const v = JSON.parse(rawStore?.getItem(NJ_TONIGHT_HIDDEN_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
  });
  // Lines the rider ticked or unticked on this visit keep their box, even when their buses come after the first 10.
  const [touched, setTouched] = useState<string[]>(() => hidden);
  const toggle = (routeId: string) => {
    setTouched(k => k.includes(routeId) ? k : [...k, routeId]);
    setHidden(h => {
      const next = h.includes(routeId) ? h.filter(x => x !== routeId) : [...h, routeId];
      try { rawStore?.setItem(NJ_TONIGHT_HIDDEN_KEY, JSON.stringify(next)); } catch { /* not saved */ }
      return next;
    });
  };
  const { rows, routes } = njTonightShown(all, hidden, touched);
  const time = (at: number) => formatTime12(at, tz, lang).replace(/ /g, "\u00a0");
  return <section className="nj-tonight" aria-labelledby="nj-tonight-title">
    <h1 id="nj-tonight-title">{n.title}</h1>
    <p className="small">{n.intro(stopName(NJ_TONIGHT_TARGET_STOP))}</p>
    <div className="nj-tonight-when">
      <label htmlFor="nj-tonight-time">{n.leavingAt}</label>
      <button type="button" className="ny-segment" aria-pressed={!isPicked} onClick={() => setHhmm('')}>{n.now}</button>
      <input id="nj-tonight-time" type="time" value={hhmm} onChange={e => setHhmm(e.currentTarget.value)} />
    </div>
    {isPicked && <p className="small nj-tonight-from" role="status">{n.from(formatTime12(picked, tz, lang).replace(/ /g, "\u00a0"), localYmd(picked, tz) !== localYmd(now, tz))}</p>}
    {routes.length > 0 && <fieldset className="nj-tonight-lines">
      <legend className="small">{n.lines}</legend>
      {routes.map(rt => <label key={rt.id} className="nj-tonight-line">
        <input type="checkbox" checked={!hidden.includes(rt.id)} onChange={() => toggle(rt.id)} /> {rt.shortName}
      </label>)}
    </fieldset>}
    <p className="tag nj-tonight-scheduled">{n.scheduled}</p>
    {rows.length ? <ol className="nj-tonight-list">{rows.map(r => {
      const g = departureGate(ds, r.dep, ctx.gates);
      const leg: Leg = { fromStopId: r.dep.pattern.stopIds[r.dep.stopIndex]!, toStopId: r.dropStopId, routeIds: [r.dep.route.id] };
      // "~" marks Dale's estimates, as on every other screen; the note under the list explains it.
      const arrive = time(r.arrives), leaves = (r.dep.estimated ? '~' : '') + time(r.dep.departs), dropAt = (r.dropEstimated ? '~' : '') + time(r.dropAt);
      const day = njLeavesDay(localYmd(r.dep.departs, tz), localYmd(now, tz));
      const drop = [stopName(r.dropStopId), ds.stops.find(s => s.id === r.dropStopId)?.city].filter(Boolean).join(", ");
      return <li key={r.dep.tripInstanceId} data-trip-instance={r.dep.tripInstanceId}>
        <button className="dep nj-tonight-row" onClick={() => onDeparture(r.dep, leg)}>
          <span className="dep-route"><RouteBadge ds={ds} routeId={r.dep.route.id} />
            <span className="nj-tonight-arrive">{njHighlight(n.arrive(arrive), [arrive])}</span></span>
          <span className="dep-main">
            <span className="nj-tonight-leaves-line">
              <span className="nj-tonight-leaves">{njHighlight(n.leaves(leaves, day === 'tomorrow' || (day && fmtYmd(day, lang))), ['Port Authority', leaves])}{r.dep.estimated && <span className="sr-only">, {t.estimatedWord}</span>}</span>
              {g && <span className="dep-gate" data-status={g.status}><GateText t={t} g={g} /></span>}
            </span>
            <span>{njHighlight(n.getOff(drop, dropAt), [dropAt, drop])}{r.dropEstimated && <span className="sr-only">, {t.estimatedWord}</span>}</span>
            {r.driveMeters >= 100 && <span className="small">{n.drive(Math.max(1, Math.round(r.driveSeconds / 60)), (r.driveMeters / 1609.344).toFixed(1))}</span>}
          </span>
        </button>
      </li>;
    })}</ol> : <p>{all.length ? n.noneTicked : isPicked ? n.noneAfter : n.none}</p>}
    {rows.some(r => r.dep.estimated || r.dropEstimated) && <p className="muted small">{t.estimatedNote}</p>}
    <p className="small nj-tonight-credit">{n.credit}</p>
  </section>;
}

const NJ_TONIGHT_HIDDEN_KEY = 'arriba.njTonight.hiddenRoutes.v1';

/** Wraps each of `parts` (in order) in a yellow highlight; the rest of `text` stays plain. */
function njHighlight(text: string, parts: string[]): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  parts.forEach((part, k) => {
    const i = rest.indexOf(part);
    if (!part || i < 0) return;
    if (i) out.push(rest.slice(0, i));
    out.push(<span key={k} className="nj-hl">{part}</span>);
    rest = rest.slice(i + part.length);
  });
  if (rest) out.push(rest);
  return out;
}

function GatesScreen({ ctx, favorites, count, onGuide, onDeparture }: { ctx: Ctx; favorites: Favorite[]; count: number; onGuide: () => void; onDeparture: (d: Departure, leg: Leg) => void }) {
  const { ds, t, now, stopName } = ctx, d = t.dash;
  const seen = new Set<string>();
  const legs = favorites.flatMap(f => [false, true].flatMap(rev => {
    const leg = legFor(ds, f, rev), key = leg && `${leg.fromStopId}>${leg.toStopId}>${[...leg.routeIds].sort().join(',')}`;
    if (!leg || !key || seen.has(key) || ds.stops.find(s => s.id === leg.fromStopId)?.terminal !== 'PABT') return [];
    seen.add(key);
    // Two saved trips between the same stops with different buses get their own lists, named by their routes.
    const routes = leg.routeIds.map(id => routeLabel(ds.routes.find(r => r.id === id)?.shortName ?? id, t.gateTurnpikeExpress)).join(', ');
    return [{ key, leg, title: `${stopName(leg.fromStopId)} → ${stopName(leg.toStopId)}${routes ? ` (${routes})` : ''}`, deps: upcomingCandidates(ds, { stopId: leg.fromStopId, toStopId: leg.toStopId, routeIds: leg.routeIds }, now, count).ahead.slice(0, count) }];
  }));
  const anyGate = legs.some(l => l.deps.some(dep => { const g = departureGate(ds, dep, ctx.gates); return !!g && g.status !== 'unknown'; }));
  return <>
  <GateGuide t={t} anyGate={anyGate} onGuide={onGuide} />
  <section className="card tab-screen" aria-labelledby="gates-title">
    <h2 id="gates-title" className="gates-heading">{d.gatesTitle}</h2>
    <p>{d.gatesIntro}</p>
    {!legs.length && <p className="muted">{d.gatesNone}</p>}
    {legs.map(l => <section key={l.key} className="gate-trip">
      <h3>{l.title}</h3>
      {l.deps.length ? <ul className="tab-list">{l.deps.map(dep => { const g = departureGate(ds, dep, ctx.gates); return <li key={dep.tripInstanceId}>
        <button type="button" className="tab-row gate-row" onClick={() => onDeparture(dep, l.leg)}>
          <RouteBadge ds={ds} routeId={dep.route.id} />
          <span><span className="gate-service">{isTurnpikeExpress(dep.route.shortName, dep.pattern.headsign) ? t.gateTurnpikeExpress : routeHeadsign(dep.pattern.headsign, dep.route.shortName, t.gateTurnpikeExpress)}</span><TimeText ctx={ctx} at={dep.departs} estimated={dep.estimated} />{localYmd(dep.departs, ctx.tz) !== localYmd(now, ctx.tz) && <span className="dep-date">{fmtYmd(localYmd(dep.departs, ctx.tz), ctx.lang)}</span>}{g && <span className="dep-gate" data-status={g.status}><GateText t={t} g={g} /></span>}</span>
          <ArrowRight />
        </button>
      </li>; })}</ul> : <p className="muted">{d.gatesNoBuses}</p>}
    </section>)}
  </section>
  </>;
}

/** The row's live line. An unconfirmed gate joins its first line, so the two never stack. */
function EvidenceLine({ t, now, observedAt, live, reason, gateUnknown, id }: {
  t: Strings; now: number; observedAt?: number; live: DepartureEvidence; reason?: string; gateUnknown: boolean; id: string;
}) {
  const source = observedAt !== undefined ? t.live.rows.sourceAge(Math.max(0, Math.floor((now - observedAt) / 1000)))
    : live.reportedAt !== undefined ? t.live.rows.reportAge(Math.max(0, Math.floor((now - live.reportedAt) / 1000))) : undefined;
  const why = live.kind !== 'live' ? reason : undefined;
  const lead = gateUnknown ? <><span className="dep-gate" data-status="unknown">{t.gateUnknown}</span> · </> : null;
  return <p id={id} className="dep-evidence">
    {source !== undefined && <span className="dep-source">{lead}{source}</span>}
    {why !== undefined && <span className="dep-reason">{source === undefined && lead}{why}</span>}
    {source === undefined && why === undefined && lead && <span className="dep-reason"><span className="dep-gate" data-status="unknown">{t.gateUnknown}</span></span>}
  </p>;
}

function homeArrivalReason(ctx: Ctx, dep: Departure, evidence: DepartureEvidence): string {
  const l = ctx.t.live.rows;
  if (evidence.kind === 'no-prediction') {
    const trip = ctx.ds.trips.find(t => t.id === dep.tripId)!;
    const starts = tripStopTimes(ctx.ds, dep)[0]?.at;
    if (trip && starts && starts > ctx.now) return l.notStarted(formatTime12(starts, ctx.tz, ctx.lang) + (localYmd(starts, ctx.tz) !== localYmd(ctx.now, ctx.tz) ? ' · ' + fmtYmd(localYmd(starts, ctx.tz), ctx.lang) : ''));
  }
  return l.reasons[evidence.kind];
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
      {advice.kind === 'leave_in' && <p className="small">{l.forBus(clock(advice.dep.departs, advice.dep.estimated), plan.walkMin, plan.cushionMin)}</p>}
      {advice.kind === 'leave_now' && <p className="small">{l.spareLeft(clock(advice.dep.departs, advice.dep.estimated), advice.spareMin, plan.cushionMin)}</p>}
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
  const results = useMemo(() => {
    if (city === undefined) return searchStops({ ...ds, stops: ds.stops.filter(goesBound) }, q); // Name/code search within the chosen direction.
    const stops = towns.find(town => town.city === city)?.stops ?? [];
    return q.trim() ? searchStops({ ...ds, stops }, q, stops.length) : stops;
  }, [ds, q, city, towns, bounds, bound]); // eslint-disable-line react-hooks/exhaustive-deps
  // A name or code that matches only stops going the other way says so, instead of "no results".
  const otherWayOnly = useMemo(() => !results.length && matchesOtherWay(ds, bounds, bound, q, city), [ds, q, city, results, bounds, bound]);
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
    <span>{s.name}</span>{s.code && <span className="small">{t.selection.stopNumber(s.code)}</span>}
  </button>;
  const saveButton = () => <button type="submit" className="primary save-trip">{t.selection.save}</button>;
  return <>{search}<form className="trip-selection" onSubmit={e => {
    e.preventDefault();
    if (!dest || !check?.ok) { setSaveError(true); destinationHeading.current?.focus(); return; }
    if (submitted.current) return; submitted.current = true;
    onSave({ id: `${stop.id}>${dest}`, label: `${stopName(stop.id)} → ${stopName(dest)}`, fromStopId: stop.id, toStopId: dest, routeIds: [] });
  }}>
    <h1>{stop.name}</h1>
    {/* Stop number and the change link share one line, wrapping only when there is no room (owner, #155). */}
    <div className="stop-number-row"><p>{stop.code ? t.selection.stopNumber(stop.code) : t.selection.numberUnknown}</p>
      <button type="button" className="link" onClick={() => { setStop(undefined); setDest(undefined); }}>{t.selection.change}</button></div>
    {info && info.headsigns.length > 0 && <><p>{t.busesHereGoTo}:</p><ul className="route-descriptions">{info.headsigns.map(text => <li key={text}>{text}</li>)}</ul></>}
    <h2 ref={destinationHeading} tabIndex={-1}>{t.whereTo}</h2>
    {dest && <p className="selected-destination"><strong>{t.selection.selected}:</strong> {stopName(dest)}</p>}
    {saveError && <p className="warn" role="alert">{check && !check.ok ? t.notServed : t.selection.choose}</p>}
    {groups.terminal.length > 0 && <div className="pinned-destinations"><h3>{t.commutePabt}</h3><div className="choice-list">{groups.terminal.map(destination)}</div></div>}
    {groups.cities.length > 0 && <fieldset className="destination-cities"><legend>{t.selection.cities}</legend>{groups.cities.map(group => <details key={group.city || 'unknown'}>
      <summary>{group.city || t.selection.unknownCity} ({group.stops.length})</summary><div className="choice-list">{group.stops.map(destination)}</div>
    </details>)}</fieldset>}
    {!stop.terminal && !destinations.some(s => s.terminal) && <p className="warn small" role="note">{t.noTerminalFromHere}</p>}
    {check && !check.ok && check.reason === 'wrong-side' && <div className="warn" role="alert"><p>{check.distanceM === undefined ? t.wrongSideNoDistance(`${check.useStop.name}${check.useStop.code ? ' · ' + t.selection.stopNumber(check.useStop.code) : ''}`) : t.wrongSide(`${check.useStop.name}${check.useStop.code ? ' · ' + t.selection.stopNumber(check.useStop.code) : ''}`, check.distanceM)}</p><button type="button" className="primary" onClick={() => pick(check.useStop)}>{t.useThatStop}</button></div>}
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
            <tr key={d.tripInstanceId} className={d.departs < now ? 'past' : ''}>
              <td className="tt-time"><button className="link-cell" onClick={() => onDeparture(d)}><TimeText ctx={ctx} at={d.departs} estimated={d.estimated} /></button></td>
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
  const boardStop = ds.stops.find((s) => s.id === dep.pattern.stopIds[dep.stopIndex]);
  if (boardStop?.terminal !== 'PABT') return undefined;
  // Usual-gate windows use service-day minutes (a 24:00 trip is 1440, not 0) and the service date's day type.
  const localMin = Math.round((ds.trips.find((x) => x.id === dep.tripId)?.times[dep.stopIndex] ?? 0) / 60);
  const wd = weekdayIndex(dep.serviceDate);
  return gateFor(dep.tripInstanceId, dep.pattern.id, localMin, wd === 5 ? 'saturday' : wd === 6 ? 'sunday' : 'weekday', ds.meta.demo ? [] : postings, ds.meta.demo ? demoUsualGates : [], ds.publishedGates, dep.pattern.variant, dep.stopIndex);
}

/** Source and receipt age of a posted gate, with the latency notice past one minute. */
const gateSource = (t: Strings, ageMs = 0) => `NJ Transit · ${t.gateReceiptAge(ageMs)}${ageMs > 60_000 ? ` · ${t.gateLatencyNotice}` : ''}`;
/** The same source line for screens: "NJ Transit" and the age never split across lines. */
const GateSource = ({ t, ageMs = 0 }: { t: Strings; ageMs?: number }) =>
  <><span className="nowrap">NJ Transit</span> · <span className="nowrap">{t.gateReceiptAge(ageMs)}</span>{ageMs > 60_000 && <> · {t.gateLatencyNotice}</>}</>;
/** Departure-row gate: a posted gate stands out, with its source and age on a quieter line under it. */
const GateText = ({ t, g }: { t: Strings; g: GateAnswer }) => g.status === 'posted'
  ? <><span className="gate-posted">{t.gatePosted(g.gate, g.door)}</span><span className="gate-row-source"><GateSource t={t} ageMs={g.ageMs} /></span></>
  : <>{gateLine(t, g)}</>;
/**
 * Every gate surface uses the same source-qualified receipt age and latency notice.
 * Published and unknown fallback lines retain their existing wording.
 */
const gateLine = (t: Strings, g: GateAnswer) =>
  g.status === 'posted' ? `${t.gatePosted(g.gate, g.door)} · ${gateSource(t, g.ageMs)}`
    : g.status === 'usual' ? t.gateUsual(g.gate, g.door)
      : g.status === 'published' ? `${t.gatePublished(g.gate, g.door)} · ${t.gateRuleTag}`
        : t.gateUnknown;

function DepartureDetail({ ctx, dep, leg, pastReports, busSession, anotherLock, lockNow, keepAwake, onKeepAwake, onLockEvent, onAdvanceDemo, onLock, onUnlock, onReturn, onRescue, onBoarding, onOpenBackup, onPenn, followControls }: {
  ctx: Ctx; dep: Departure; leg: Leg; pastReports: PastReport[]; busSession?: BusSession; anotherLock: boolean; lockNow: number;
  keepAwake: boolean; onKeepAwake: (value: boolean) => void; onLockEvent: (event: BusSessionEvent) => void;
  onAdvanceDemo: (minutes: number) => void; onLock: () => void; onUnlock: () => void;
  onReturn: (dep: Departure, leg: Leg) => void;
  onRescue: () => void;
  onOpenBackup: (o: RescueOption) => void;
  onBoarding: () => void;
  onPenn: () => void;
  followControls?: ReactNode;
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
  const gate = departureGate(ds, dep, ctx.gates);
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
        lock={busSession ? undefined : { another: anotherLock, onLock, onUnlockOther: onUnlock }} locked={!!busSession} lockedVehicleId={busSession?.lock.vehicleId} />
      {alightNote && <p className="warn small" role="note">{alightNote}</p>}
      {ds.meta.transcribed && isNjtHoliday(dep.serviceDate) && <p className="warn small" role="note">{t.holidayOn}</p>}
      {clockChange && <p className="warn small" role="note">{clockChange === 'back' ? t.clockBackTrip : t.clockAheadTrip}</p>}
      {busSession && <BusLockPanel ds={ds} session={busSession} alightIndex={alightIndex} now={lockNow} t={t} lang={ctx.lang}
        keepAwake={keepAwake} onKeepAwake={onKeepAwake} onEvent={onLockEvent} onAdvanceDemo={onAdvanceDemo} onUnlock={onUnlock}
        gateText={(o) => { const g = departureGate(ds, o.dep, ctx.gates); return g && gateLine(t, g); }}
        badge={(routeId) => <RouteBadge ds={ds} routeId={routeId} />} onOpenBackup={onOpenBackup} onAlternatives={onRescue} onPenn={onPenn} followControls={followControls} />}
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
        const wd = weekdayIndex(dep.serviceDate);
        return summary && <PastReports summary={summary} dayType={wd === 5 ? 'saturday' : wd === 6 ? 'sunday' : 'weekday'} t={t} fmtDate={(d) => fmtYmd(d, ctx.lang)} />;
      })()}
      {busSession && busSession.departure.stopIndex !== null && <HowSure ds={ds} dep={{ ...busSession.departure, stopIndex: busSession.departure.stopIndex }} lang={ctx.lang} api={LIVE_API}
        toStopId={leg.toStopId} place={stopName(leg.toStopId)} />}
      <button className="boarding-open" onClick={onBoarding}>{t.boarding.open}</button>
      <div className="card trip-ticket">
        <p className="trip-ticket-label">{t.tripCard}</p>
        <div className="row-between">
          <div><span className="muted">{t.departs}</span><div className="big-time"><TimeText ctx={ctx} at={dep.departs} estimated={dep.estimated} /></div></div>
          {alightIndex > dep.stopIndex && (
            <div className="right">{scheduledArrival
              ? <><span className="muted">{t.arrivesLabel}</span><div className="big-time"><TimeText ctx={ctx} at={scheduledArrival.at} estimated={scheduledArrival.estimated} /></div></>
              : <span className="muted">{t.arrival.scheduleUnknown}</span>}</div>
          )}
        </div>
        <p className="badge-sched block" title={t.scheduledOnlyWhy}>{t.scheduledOnly}</p>
        <p className="muted small">{ds.meta.realtime ? t.live.scheduleHelp : t.scheduledOnlyHelp}</p>
        {(dep.estimated || (alightIndex > dep.stopIndex && times[alightIndex]?.estimated)) && <p className="muted small">{t.estimatedNote}</p>}
      </div>

      <EarlierBuses onOpen={ctx.openEarlier} onChase={ctx.chaseEarlier} ds={ds} stop={dep.pattern.stopIds[dep.stopIndex]!} direction={dep.pattern.directionId} routeIds={[dep.route.id]} lang={ctx.lang} now={ctx.now} api={LIVE_API} />

      <LastReturnCard ds={ds} outbound={dep} toStopId={leg.toStopId} t={t} lang={ctx.lang} now={ctx.now} onOpen={onReturn} />
      {/* Heading out of New York is heading home; into Port Authority it is just "other buses there". */}
      <button className="ghost rescue-open" onClick={onRescue}>{ds.stops.find((s) => s.id === leg.toStopId)?.terminal ? t.rescue.otherWays : t.rescue.title}</button>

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

      {gate && (
        <div className="card gate-card" data-status={gate.status}>
          <h2>{t.gateTitle}</h2>
          {gate.status === 'posted' && <><p className="gate-big">{t.gatePosted(gate.gate, gate.door)}</p><p className="muted small gate-source"><GateSource t={t} ageMs={gate.ageMs} /></p></>}
          {gate.status === 'usual' && <><p className="gate-big">{t.gateUsual(gate.gate, gate.door)}</p><p className="muted small">{t.gateUsualNote(gate.samples)}</p></>}
          {gate.status === 'published' && <><p className="gate-big">{t.gatePublished(gate.gate, gate.door)}</p><p className="muted small">{t.gatePublishedNote(fmtYmd(gate.effective, ctx.lang))}</p></>}
          {gate.status === 'unknown' && <p className="gate-big">{t.gateUnknown}</p>}
          <p className="small">{t.gateConfirm}</p>
          {!ds.meta.demo && <p className="muted small" role="note">{t.gateConstruction}</p>}
          <p className="warn small" role="note">{t.ticketWarning}</p>
          <a className="link" href="https://www.njtransit.com/app" target="_blank" rel="noreferrer">{t.buyTicket} ↗</a>
        </div>
      )}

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

function SettingsScreen({ ctx, settings, setSettings, onGuide, historyCount, onClearHistory }: {
  ctx: Ctx; settings: Settings; setSettings: (s: Settings) => void; onGuide: () => void; historyCount: number; onClearHistory: () => boolean;
}) {
  const { t, ds } = ctx;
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
  const opt = <K extends keyof Settings>(k: K, v: Settings[K], label: string) => (
    <button className="chip" aria-pressed={settings[k] === v} onClick={() => setSettings({ ...settings, [k]: v })}>{label}</button>
  );
  const [showData, setShowData] = useState(false);
  return (
    <section>
      <h1>{t.settings}</h1>
      <label className="lock-toggle"><input type="checkbox" checked={settings.liveMotion} onChange={e => setSettings({ ...settings, liveMotion: e.currentTarget.checked })} />{t.live.motion}</label>
      <p className="small muted">{t.live.motionNote}</p>
      <h2>{t.lockedAlerts.settingsHeading}</h2>
      <p className="small muted">{t.lockedAlerts.settingsNote}</p>
      <LockedAlertsSetting t={t} />
      <h2>{t.language}</h2>
      <div className="choice-list">{opt('lang', 'en', 'English')}{opt('lang', 'es', 'Español')}</div>
      <h2>{t.bilingualButtons.title}</h2>
      <div className="choice-list" role="group" aria-label={t.bilingualButtons.title}>{opt('bilingualButtons', false, t.bilingualButtons.off)}{opt('bilingualButtons', true, t.bilingualButtons.on)}</div>
      <p className="small muted">{t.bilingualButtons.note}</p>
      <h2>{t.slogans.title}</h2>
      <div className="choice-list" role="group" aria-label={t.slogans.title}>{opt('rotateSlogans', false, t.slogans.fixed)}{opt('rotateSlogans', true, t.slogans.rotate)}</div>
      <p className="small muted">{t.slogans.note}</p>
      <h2>{t.skin}</h2>
      <div className="choice-list">{SKINS.map((k) => <span key={k}>{opt('skin', k, t.skins[k])}</span>)}</div>
      <p className="muted small">{t.skinNote}</p>
      <HomePhotoSettings t={t} />
      <h2>{t.theme}</h2>
      <div className="choice-list">{opt('theme', 'system', t.themeSystem)}{opt('theme', 'light', t.themeLight)}{opt('theme', 'dark', t.themeDark)}</div>
      {settings.skin !== 'clean' && <p className="muted small">{t.themeCleanOnly}</p>}
      <h2>{t.departuresShown}</h2>
      <div className="choice-list">{opt('count', 3, '3')}{opt('count', 5, '5')}</div>
      <h2>{t.guide.title}</h2>
      <button className="ghost" onClick={onGuide}>{t.guideOpen}</button>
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
      <p className="small">{versionLine(t, ctx.lang, ctx.tz)}</p>
      <p className="small"><a className="link" href={`${import.meta.env.BASE_URL}licenses.txt`}>{t.licenses}</a></p>
      <h2>{t.dataSource}</h2>
      {NY_NOW && <p className="small">{t.nyNow.privacy}</p>}
      {CONTACT_EMAIL && <p className="small">{t.nyNow.contact}{' '}<a className="link" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a></p>}
      {ds.meta.realtime && <p className="small">{t.live.source}</p>}
      <p className="small">{ds.meta.source} · {ds.meta.feedVersion}</p>
      {ds.meta.transcribed && <p className="small">{t.transcribedBanner(fmtYmd(ds.meta.transcribed.issued, settings.lang))}</p>}
      {ds.meta.stopCities && <p className="small">{ds.meta.stopCities.state === 'verified' ? <>{t.selection.citySource} {new Intl.DateTimeFormat(settings.lang, { timeZone: ctx.tz, dateStyle: 'medium' }).format(new Date(ds.meta.stopCities.retrievedAt))}</> : t.selection.cityUnavailable}</p>}
      <p className="small muted">{dataNotice(ds, t)}</p>
      {LIVE_API && <button className="ghost data-toggle" aria-expanded={showData} onClick={() => setShowData(v => !v)}>{t.seeRecorded}</button>}
      {showData && LIVE_API && <DataUsage api={LIVE_API} lang={settings.lang} tz={ctx.tz} />}
      <p className="small muted">{t.appTagline}</p>
    </section>
  );
}
