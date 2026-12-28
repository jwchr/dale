import { useEffect, useMemo, useRef, useState } from 'react';
import type { BusSession } from '../domain/busLock';
import { loadEarlierBuses } from '../data/earlierBuses';
import { earlierBusTrip, parseEarlierQuery, type EarlierAnswer, type EarlierBus, type EarlierTime } from '../domain/earlierBuses';
import { formatTime12, localYmd } from '../domain/time';
import { isTurnpikeExpress, routeLabel } from '../domain/routeDisplay';
import { placeNameCase } from '../domain/stopNameCase';
import { lockableTrips } from '../domain/schedule';
import { notLeftYet } from '../domain/notLeft';
import { alightableIndex, boardIndex, samePlace } from '../domain/place';
import type { Dataset, Departure } from '../domain/types';
import { displayStopName, strings, type Lang, type Strings } from './i18n';

export interface EarlierSelection {
  stop: string;
  toStop?: string;
  routeIds: string[];
  direction?: 0 | 1;
}

interface EarlierData extends EarlierSelection { ds: Dataset; lang: Lang; now: number; api?: string }

function useEarlierBuses({ ds, stop, routeIds, direction, toStop, now, api }: EarlierData) {
  const today = localYmd(now, ds.meta.timezone);
  const schedule = useMemo(() => lockableTrips(ds, { stopId: stop, routeIds, directionId: direction }, now).filter((d): d is Departure =>
    d.stopIndex !== null && localYmd(d.departs, ds.meta.timezone) === today
    && (!toStop || alightableIndex(ds, d.pattern, toStop, d.stopIndex + 1) > d.stopIndex)),
  // The lockable pool changes at Eastern midnight. Exact elapsed times are checked below on each tick.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [ds, today, stop, routeIds.join('|'), direction, toStop]);
  const queries = useMemo(() => {
    const routes = new Set(routeIds), seen = new Set<string>();
    return ds.patterns.flatMap(p => {
      const index = boardIndex(ds, p, stop);
      if ((routes.size > 0 && !routes.has(p.routeId)) || index < 0 || (direction !== undefined && p.directionId !== direction)
        || (toStop && !p.stopIds.some((id, i) => samePlace(ds, id, toStop) && i > index))) return [];
      const route = ds.routes.find(r => r.id === p.routeId)?.shortName;
      const key = `${route}|${p.directionId}`;
      if (!route || seen.has(key)) return [];
      seen.add(key);
      const query = parseEarlierQuery(new URLSearchParams({ route, stop, direction: String(p.directionId) }), ds);
      return query ? [query] : [];
    });
  }, [ds, stop, routeIds.join('|'), direction, toStop]);
  const key = `${today}|${JSON.stringify(queries)}`;
  const [view, setView] = useState<{ key: string; answers?: (EarlierAnswer | undefined)[] }>({ key: '' });
  useEffect(() => {
    // Nothing to ask the server: answer at once, with no timer or visibility listener (Neon BONUS Nov24).
    if (!api || ds.meta.demo || !queries.length) { setView({ key, answers: [] }); return; }
    let alive = true;
    const end = pollWhileVisible(async isLatest => {
      const answers = await Promise.all(queries.map(q => loadEarlierBuses(api, q, today)));
      if (alive && isLatest()) setView({ key, answers });
    }, typeof document === 'undefined' ? undefined : document, 60_000);
    return () => { alive = false; end(); };
  }, [key, today, api, ds.meta.demo]);
  const answers = view.key === key ? view.answers : undefined;
  const valid = answers?.map(a => a && localYmd(a.generatedAt, ds.meta.timezone) === today
    && now - a.generatedAt < 10 * 60_000 ? '1' : '0').join('');
  const history = useMemo(() => answers?.map((a, index) => valid?.[index] === '1' ? a : undefined) ?? [], [answers, valid]);
  const next = schedule.findIndex(dep => dep.departs >= now);
  const elapsed = next < 0 ? schedule.length : next;
  // A late bus still on its way has not left, whatever its timetable says.
  const gone = schedule.slice(0, elapsed).filter(d => !notLeftYet(d, now));
  // Rebuild only when a departure crosses the cutoff, a late bus leaves or history changes. Source ages still update each tick.
  const rows = useMemo(() => earlierRows(gone, history.filter((a): a is EarlierAnswer => !!a), now),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [schedule, gone.map(d => d.tripInstanceId).join('|'), history]);
  return {
    rows,
    coverage: queries.map((query, index) => ({ query, answer: history[index] })),
    loading: !!api && !ds.meta.demo && view.key !== key,
  };
}

/** How long a bus has "just left": long enough to go after it by car. After that the red card comes down; the list of today's buses stays. */
export const JUST_LEFT_MS = 10 * 60_000;

export function EarlierBuses({ onOpen, onChase, ...data }: EarlierData & {
  onOpen: (selection: EarlierSelection, button: HTMLButtonElement) => void;
  /** Starts following the bus that just left; absent while another bus is locked. */
  onChase?: ((dep: Departure, bus: EarlierBus, selection: EarlierSelection) => void) | undefined;
}) {
  const { ds, stop, routeIds, direction, toStop, lang, now } = data;
  const t = strings[lang], s = t.earlierBuses;
  const { rows } = useEarlierBuses(data);
  const newest = rows[0];
  const today = localYmd(now, ds.meta.timezone);
  // Chase only a bus that still goes on to the rider's drop-off. Matching uses the service-date pool, so it is cached per date.
  const dep = useMemo(() => {
    const d = onChase && newest ? earlierBusTrip(ds, newest, stop, now) : undefined;
    return d && d.stopIndex !== null && (!toStop || alightableIndex(ds, d.pattern, toStop, d.stopIndex + 1) > d.stopIndex) ? d : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!onChase, newest, ds, stop, toStop, today]);
  if (!newest) return null;
  const selection = { stop, routeIds, direction, toStop };
  const route = routeLabel(newest.route, t.gateTurnpikeExpress);
  const gps = fromGps(newest.stop) ? newest.stop.evidence! : undefined;
  const at = gps ? gps.at : newest.stop.scheduledAt;
  // A stop time Dale filled in is never shown, but the time that orders the row still says when the card comes down.
  const left = at ?? newest.order;
  const fresh = left === undefined || now - left <= JUST_LEFT_MS;
  const shown = (when: number) => `${gps?.kind === 'gps-estimate' ? '~' : ''}${earlierClock(ds, lang, now, when)}`;
  // Jeff, Dec 22, 2026: the red card says only "Just left 165 · 9:20 AM" with the Chase button; where the time
  // comes from stays in the button's accessible text and on the list it opens.
  return <div className="just-left-block">
    {fresh && <div className="just-left-card">
      <button type="button" className="just-left" onClick={e => onOpen(selection, e.currentTarget)}>
        <span className="just-left-line"><strong>{s.justLeft}</strong>{' '}
          <span className="just-left-route">{isTurnpikeExpress(newest.route) ? '165' : newest.route}</span>
          {isTurnpikeExpress(newest.route) && <> {t.gateTurnpikeExpress}</>}
          {' '}<span>{'·\u00a0'}{at === null ? s.unknown : shown(at)}</span>
          <span className="sr-only">{gps && at !== null && <>{' · '}{s.leftStopAt(shown(at))}</>}{!gps && at !== null && <>{' · '}{s.noGps}</>}{' · '}<EarlierSource bus={newest} ds={ds} lang={lang} now={now} brief /></span>
        </span>
      </button>
      {dep && onChase && <button type="button" className="just-left-chase" onClick={() => onChase(dep, newest, selection)}>{s.chase}</button>}
    </div>}
    <button type="button" className="dash-fullday just-left-all" onClick={e => onOpen(selection, e.currentTarget)}>
      <span>{s.seeAll}</span><span aria-hidden="true">›</span></button>
  </div>;
}

export function EarlierBusList({ session, onSelect, onUnlock, ...data }: EarlierData & {
  session?: BusSession;
  onUnlock?: () => void;
  onSelect: (dep: Departure, bus: EarlierBus) => void;
}) {
  const { ds, lang, now, stop, api } = data;
  const t = strings[lang], s = t.earlierBuses;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus({ preventScroll: true });
  }, []);
  const { rows, coverage, loading } = useEarlierBuses(data);
  const today = localYmd(now, ds.meta.timezone);
  const matches = useMemo(() => rows.map(bus => earlierBusTrip(ds, bus, stop, now)),
    // Matching uses the service-date pool, so advancing the clock within the same date does not change the result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, ds, stop, today]);
  const blocked = !!session;
  const notReporting = !!session && ['stale', 'vanished'].includes(session.lock.status);
  return <section className="card earlier-buses" aria-labelledby="earlier-heading">
    <h1 id="earlier-heading" tabIndex={-1} ref={heading}>{s.title}</h1>
    {!rows.length && <p className="muted">{loading ? s.loading : s.empty}</p>}
    {blocked && <><p className="small" role="status">{t.busLock.anotherLock}</p>
      {onUnlock && <button type="button" className="wide" onClick={onUnlock}>{t.busLock.unlockOther}</button>}</>}
    {rows.length > 0 && <ul className="earlier-list">{earlierKeys(rows).map(([bus, key], index) => {
      const dep = matches[index];
      const title = dep ? followTitle(ds, t, dep) : `${routeLabel(bus.route, t.gateTurnpikeExpress)} · ${bus.direction === 0 ? t.dash.toNewYork : t.dash.toNewJersey}`;
      const at = fromGps(bus.stop) ? bus.stop.evidence!.at : bus.stop.scheduledAt;
      const label = <><strong>{title}</strong><span>{at === null ? s.unknown : `${bus.stop.evidence?.kind === 'gps-estimate' ? '~' : ''}${earlierClock(ds, lang, now, at)}`}</span>
        <span className="small muted"><EarlierSource bus={bus} ds={ds} lang={lang} now={now} /></span>
        {notReporting && dep && session.departure.tripInstanceId === dep.tripInstanceId && <span className="small warn">
          {s.notReporting}{session.lock.last && <> · {s.gpsShort} · {t.busLock.age(Math.max(0, Math.floor((now - session.lock.last.observedAt) / 1000)))}</>}
        </span>}</>;
      return <li key={key}>
        {dep && !blocked ? <button type="button" className="earlier-row" onClick={() => onSelect(dep, bus)}>{label}</button>
          : <div className="earlier-row">{label}</div>}
        {(bus.stop.evidence || bus.portAuthority) && <EarlierBusDetails bus={bus} ds={ds} lang={lang} now={now} />}
      </li>;
    })}</ul>}
    {!!api && !ds.meta.demo && !loading && coverage.map(({ query, answer }) => <p key={`${query.route}|${query.direction}`} className="small muted">
      {routeLabel(query.route, t.gateTurnpikeExpress)} · {answer ? <>
        {s.coverage} {earlierClock(ds, lang, now, answer.coverageStart)} · {s.through} {earlierClock(ds, lang, now, answer.through)}
        {answer.gap && <> · {s.gap}</>}
      </> : s.unavailable}
    </p>)}
    {coverage.some(x => x.answer?.items.length) && <p className="small muted">{s.explain}</p>}
  </section>;
}

export function earlierClock(ds: Dataset, lang: Lang, now: number, at: number) {
  const timeZone = ds.meta.timezone;
  const clock = formatTime12(at, timeZone, lang);
  const locale = lang === 'es' ? 'es-US' : 'en-US';
  const repeating = [at - 3600_000, at + 3600_000].some(other => formatTime12(other, timeZone, lang) === clock);
  const zone = repeating ? new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'short' })
    .formatToParts(at).find(part => part.type === 'timeZoneName')?.value : undefined;
  const display = localYmd(at, timeZone) === localYmd(now, timeZone) ? clock
    : new Intl.DateTimeFormat(locale, { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(at);
  return zone ? `${display} ${zone}` : display;
}

export function followTitle(ds: Dataset, t: Strings, dep: Departure) {
  const sign = dep.pattern.headsign.trim();
  const [prefix, ...rest] = sign.split(/\s+/);
  const destination = prefix?.toUpperCase() === dep.route.shortName.toUpperCase() ? rest.join(' ') : sign;
  const finalStop = dep.pattern.stopIds.at(-1);
  const headsign = (destination && placeNameCase(destination)) || displayStopName(ds.stops.find(s => s.id === finalStop), t);
  return t.earlierBuses.to(routeLabel(dep.route.shortName, t.gateTurnpikeExpress), headsign);
}

/** A time NJ Transit GPS supports: a stopped sample, or a pass worked out from positions. */
const fromGps = (t: EarlierTime) => t.evidence?.kind === 'gps' || t.evidence?.kind === 'gps-estimate';

/** `brief` drops the "Scheduled to have left" label where the line already says "schedule time, no GPS". */
export function EarlierSource({ bus, ds, lang, now, brief }: { bus: EarlierBus; ds: Dataset; lang: Lang; now: number; brief?: boolean }) {
  const t = strings[lang], s = t.earlierBuses;
  const gps = fromGps(bus.stop) ? bus.stop.evidence! : undefined;
  if (gps) return <>{gps.kind === 'gps-estimate' ? s.estimated : s.gpsShort} · {t.busLock.age(Math.max(0, Math.floor((now - gps.sourceAt) / 1000)))}</>;
  return <>{!brief && <>{s.scheduledLeft} · </>}{ds.meta.demo ? s.demoSchedule : s.scheduleSource}</>;
}

/** Schedule rows cover the day. Available history supplies evidence, never trip identity. */
export function earlierRows(schedule: Departure[], history: EarlierAnswer[], now: number): EarlierBus[] {
  const observed = history.flatMap(a => a.items);
  const key = (route: string, direction: number, at: number | null) => `${route}|${direction}|${at}`;
  const seen = new Set(observed.map(b => key(b.route, b.direction, b.order ?? b.stop.scheduledAt)));
  const timetable = new Map<string, EarlierBus>();
  for (const dep of schedule) {
    if (dep.departs >= now) continue;
    const route = dep.route.shortName, direction = dep.pattern.directionId;
    const id = key(route, direction, dep.departs);
    const previous = timetable.get(id);
    if (seen.has(id) || (previous && (dep.estimated || previous.stop.scheduledAt !== null))) continue;
    timetable.set(id, { route, direction, order: dep.departs,
      stop: { scheduledAt: dep.estimated ? null : dep.departs, evidence: null }, portAuthority: null });
  }
  const order = (b: EarlierBus) => (fromGps(b.stop) ? b.stop.evidence!.at : b.order ?? b.stop.scheduledAt) ?? 0;
  return [...observed, ...timetable.values()].sort((a, b) => order(b) - order(a));
}

export function EarlierBusDetails({ bus, ds, lang, now }: { bus: EarlierBus; ds: Dataset; lang: Lang; now: number }) {
  const t = strings[lang], s = t.earlierBuses;
  const clock = (at: number) => earlierClock(ds, lang, now, at);
  const evidence = (time: EarlierTime) => {
    const e = time.evidence;
    return e ? <div>{e.kind === 'gps' ? s.observed : e.kind === 'gps-estimate' ? s.estimated : s.expected}: {e.kind === 'gps-estimate' ? '~' : ''}{clock(e.at)}{e.minutesLate !== null && <> · {s.late(e.minutesLate)}</>}
      <span className="small muted earlier-source">{e.kind === 'gps' ? s.gps : e.kind === 'gps-estimate' ? s.gpsEstimate : s.prediction} · {t.busLock.age(Math.max(0, Math.floor((now - e.sourceAt) / 1000)))}</span></div> : null;
  };
  return <dl className="small earlier-detail">
    {([[s.atStop, bus.stop], ...(bus.portAuthority !== null ? [[s.terminal, bus.portAuthority] as const] : [])] as const).map(([label, time]) => <div key={label}>
      <dt>{label}</dt><dd>{s.scheduled}: {time.scheduledAt === null ? s.unknown : clock(time.scheduledAt)}
        {evidence(time)}
      </dd></div>)}
  </dl>;
}

/** Stable list keys, so a newly listed bus does not close an open row (Neon BONUS Nov24). */
/** Row keys that stay the same while a prediction moves, so an open row stays open (CodeRabbit #281). */
export function earlierKeys(items: EarlierBus[]): [EarlierBus, string][] {
  const seen = new Map<string, number>();
  return items.map(bus => {
    const base = `${bus.route}|${bus.direction}|${bus.order ?? bus.stop.scheduledAt ?? `e${bus.stop.evidence?.at ?? ''}`}`, n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return [bus, n ? `${base}|${n}` : base];
  });
}

type VisibilityDoc = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
/**
 * Runs `load` now, every `everyMs` while the page is visible, and again when it becomes visible
 * (audit, Nov 24, 2026): a hidden tab does not poll, and only the newest run may show its answer,
 * so a slow older request can never replace a newer list.
 */
export function pollWhileVisible(load: (isLatest: () => boolean) => Promise<void> | void, doc: VisibilityDoc | undefined, everyMs: number, clock: () => number = Date.now): () => void {
  let latest = 0, lastRun = -Infinity, timer: ReturnType<typeof setTimeout> | undefined;
  const visible = () => doc?.visibilityState !== 'hidden';
  // Each run restarts the cadence; a hidden tab lets the timer lapse until it is shown again (Neon BONUS Nov24).
  const tick = () => { timer = undefined; if (visible()) run(); };
  const run = () => {
    const ticket = ++latest; lastRun = clock();
    clearTimeout(timer); timer = setTimeout(tick, everyMs);
    void load(() => ticket === latest);
  };
  // Showing the tab polls only when the last answer is a full interval old, so quick tab switches send nothing.
  // Otherwise a timer that lapsed while hidden is restarted for the rest of the interval, so a clock that
  // stepped back or a timer that fired early can never leave a shown tab without polls (Neon Nov24 d).
  const onChange = () => {
    if (!visible()) return;
    const since = clock() - lastRun;
    if (since >= everyMs) run();
    else if (timer === undefined) timer = setTimeout(tick, Math.min(everyMs, Math.max(0, everyMs - since)));
  };
  if (visible()) run();
  doc?.addEventListener('visibilitychange', onChange);
  return () => { clearTimeout(timer); doc?.removeEventListener('visibilitychange', onChange); };
}
