// "Stops near me" (issue #31): opt-in, one position from the device, used locally to list nearby
// stops and then dropped. Never stored, logged or sent. The rider picks the stop; the direction guard
// and the printed fare zones still decide the rest. Explains when stops have no coordinates.
import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { mapIsDark } from './SkinBackdrop';

const NearMap = lazy(() => import('./NearMap'));

/** If the map's code cannot load (offline, bad deploy), show the map's failure note and keep the list. */
class MapGuard extends Component<{ fallback: ReactNode; onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
import { hasStopLocations, nearbyStops } from '../domain/direction';
import type { Dataset, Stop } from '../domain/types';
import { StopChoice } from './StopChoice';
import type { Strings } from './i18n';

const RADIUS_M = 500;
/** A position less precise than this may not pick out the nearest corner. */
const ROUGH_M = 150;
/** Some browsers never answer a dismissed prompt; stop waiting after this long. */
const ATTEMPT_MS = 10_000;
/** Distances are shown to 10 m: enough to choose a corner, too coarse to pin down where the rider stands. */
const roundTo10 = (m: number) => Math.max(10, Math.round(m / 10) * 10);

type State =
  | { status: 'idle' }
  | { status: 'asking'; fallback: boolean }
  | { status: 'done'; results: ReturnType<typeof nearbyStops>; accuracyM: number; you: { lat: number; lon: number } }
  | { status: 'denied' | 'failed' | 'timeout' | 'unsupported' };

/** `autoAsk`: the rider already tapped "Use my location" on home, so ask once on opening instead of a second tap. */
/** `filter`: only stops going the rider's chosen way (Find a stop's direction choice). */
/** `onExpand`: while a search or town hides the nearby list, tapping the button clears it so the result shows. */
export function NearMe({ ds, t, onPick, autoAsk, visible, filter, leading, collapsed, onExpand }: { ds: Dataset; t: Strings; onPick: (s: Stop) => void; autoAsk?: boolean; visible: boolean; filter?: (s: Stop) => boolean; leading?: ReactNode; collapsed?: boolean; onExpand?: () => void }) {
  const n = t.nearMe;
  const [state, setState] = useState<State>({ status: 'idle' });
  const [mapFailed, setMapFailed] = useState(false);
  const giveUp = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const requestId = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const unavailable = useRef<HTMLParagraphElement>(null);
  const unavailableFocused = useRef(false);
  const autoAsked = useRef(false);
  const autoAskPending = useRef(false);
  const hasLocations = hasStopLocations(ds);
  useEffect(() => {
    setState({ status: 'idle' });
    return () => {
      requestId.current++;
      clearTimeout(giveUp.current);
      // A dataset refresh may cancel a GPS fix, but must not consume the rider's shortcut tap.
      if (autoAskPending.current) autoAsked.current = false;
      autoAskPending.current = false;
    };
  }, [ds]);
  const askRef = useRef<() => void>(undefined);
  askRef.current = ask;
  useEffect(() => {
    if (autoAsk && visible) (heading.current ?? unavailable.current)?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!hasLocations || !unavailableFocused.current) return;
    unavailableFocused.current = false;
    // Restore focus only if the removed note held it and the rider has not moved elsewhere.
    if (autoAsk && document.activeElement === document.body && !heading.current?.closest('[hidden]')) heading.current?.focus();
  }, [autoAsk, hasLocations]);
  useEffect(() => {
    if (!autoAsk || !visible || !hasLocations || autoAsked.current) return;
    let cancelled = false;
    // Let StrictMode's setup/cleanup replay finish before consuming this shortcut tap.
    queueMicrotask(() => {
      if (cancelled || autoAsked.current || heading.current?.closest('[hidden]')) return;
      autoAsked.current = true;
      autoAskPending.current = true;
      askRef.current?.();
    });
    return () => { cancelled = true; };
  }, [autoAsk, visible, hasLocations, ds]);

  function ask() {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      autoAskPending.current = false;
      setState({ status: 'unsupported' }); return;
    }
    const id = ++requestId.current;
    let attempt = 0;
    const finish = (next: State) => {
      requestId.current++; // Ignore late callbacks after success, failure, retry or navigation.
      clearTimeout(giveUp.current);
      autoAskPending.current = false;
      setState(next);
    };
    const locate = (highAccuracy: boolean) => {
      const currentAttempt = ++attempt;
      const active = () => requestId.current === id && attempt === currentAttempt;
      setState({ status: 'asking', fallback: !highAccuracy });
      const failed = (code: number) => {
        if (!active()) return;
        clearTimeout(giveUp.current);
        if (code === 1) finish({ status: 'denied' });
        else if (highAccuracy) locate(false); // One bounded fallback, useful on computers without GPS.
        else finish({ status: code === 3 ? 'timeout' : 'failed' });
      };
      clearTimeout(giveUp.current);
      giveUp.current = setTimeout(() => failed(3), ATTEMPT_MS);
      try {
        navigator.geolocation.getCurrentPosition(p => {
          if (!active()) return;
          const { latitude: lat, longitude: lon, accuracy } = p.coords;
          if (![lat, lon, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || accuracy < 0) {
            failed(2); return;
          }
          // Coordinates stay in screen memory only (the list and the small map); no storage, logs,
          // external geocoder or background position watcher.
          const results = nearbyStops(ds, { lat, lon }, RADIUS_M, Infinity).map(x => ({ ...x, distanceM: roundTo10(x.distanceM) }));
          finish({ status: 'done', results, accuracyM: Math.round(accuracy), you: { lat, lon } });
        }, e => failed(e.code), { enableHighAccuracy: highAccuracy, timeout: 8_000, maximumAge: 60_000 });
      } catch { failed(2); }
    };
    locate(true);
  }

  // Every stop within the radius is kept until here; a Port Authority group counts if any platform goes the chosen way.
  const shown = state.status === 'done' ? state.results.filter(r => !filter || r.stopIds.some(id => filter({ ...r.stop, id }))).slice(0, 5) : [];
  const otherWay = state.status === 'done' && !!filter && state.results.length > 0 && !shown.length;
  const showMap = hasLocations && !!leading && state.status === 'done' && shown.length > 0 && shown.every(r => r.stop.lat != null && r.stop.lon != null);
  // A new map mounts after the list was hidden or emptied; it gets a fresh try, so its numbers come back with it.
  const mapGone = !!collapsed || !showMap;
  useEffect(() => { if (mapGone) setMapFailed(false); }, [mapGone]);

  const note = <p ref={unavailable} tabIndex={-1} className="muted small" role="note"
    onFocus={() => { unavailableFocused.current = true; }} onBlur={() => { unavailableFocused.current = false; }}>{n.unavailable}</p>;
  // Without stop locations the direction choice must still show, or stops going the other way could never be found.
  if (!hasLocations) return leading ? <div className="near-me"><div className="bound-row">{leading}</div>{!collapsed && note}</div> : note;

  const numbered = showMap && !mapFailed;
  const jump = (i: number) => { const li = document.getElementById(`near-${i}`); li?.scrollIntoView({ block: 'center' }); li?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true }); };
  return (
    <div className="near-me">
      {autoAsk && !collapsed && <h2 ref={heading} tabIndex={-1} className={leading ? 'sr-only' : undefined}>{n.button}</h2>}
      {/* Jeff, Dec 4: no dead space; on Find a stop the direction choice and this button share one row. */}
      <div className={leading ? 'near-me-row' : undefined}>{leading}<button className={leading ? 'chip' : undefined} onClick={() => { if (collapsed) onExpand?.(); ask(); }} disabled={state.status === 'asking'}>{n.button}</button></div>
      {!collapsed && <>
      {!showMap && <p className="muted small">{n.explain}</p>}
      <div role="status">
        {state.status === 'asking' && <p className="small">{state.fallback ? n.fallback : n.asking}</p>}
        {state.status === 'denied' && <p className="warn small">{n.denied}</p>}
        {state.status === 'failed' && <p className="warn small">{n.failed}</p>}
        {state.status === 'timeout' && <p className="warn small">{n.timeout}</p>}
        {state.status === 'unsupported' && <p className="warn small">{n.unsupported}</p>}
        {state.status === 'done' && !shown.length && <p className="small">{otherWay ? n.noneThisWay(RADIUS_M) : n.none(RADIUS_M)}</p>}
        {state.status === 'done' && shown.length > 0 && <>
          <p className="small">{n.results(state.accuracyM)}</p>
          {state.accuracyM > ROUGH_M && <p className="warn small">{n.rough}</p>}
        </>}
      </div>
      {['denied', 'failed', 'timeout'].includes(state.status) && <details className="small"><summary>{n.help}</summary><p>{n.helpText}</p></details>}
      {showMap && state.status === 'done' && <>
        <MapGuard fallback={<p className="warn small" role="note">{n.mapFailed}</p>} onFail={() => setMapFailed(true)}><Suspense fallback={<div className="route-map near-map" />}><NearMap you={state.you} stops={shown.map(r => ({ id: r.stop.id, lat: r.stop.lat!, lon: r.stop.lon! }))} dark={!!mapIsDark()} label={n.mapLabel} controls={{ title: n.mapTitle, credits: n.mapCredits, feedback: n.mapFeedback }} failedText={n.mapFailed} onPin={jump} onFail={() => setMapFailed(true)} /></Suspense></MapGuard>
      </>}
      {state.status === 'done' && shown.length > 0 && (
        <ul className={numbered ? 'results numbered' : 'results'}>
          {shown.map(({ stop, distanceM, stopIds }, i) => (
            <li key={stop.id} id={`near-${i}`} data-n={numbered ? i + 1 : undefined}><StopChoice ds={ds} stop={stop} stopIds={stopIds} t={t} onPick={onPick} distance={n.distance(distanceM)} /></li>
          ))}
        </ul>
      )}
      </>}
    </div>
  );
}
