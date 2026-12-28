// The rider's own phone position, shared by ride mode (StripMap) and the home map (#101). Opt-in only: it runs
// only while `enabled` (the rider tapped to turn it on) and the screen using it is open. The position stays in
// memory on this phone; nothing is stored, logged or sent.
import { useEffect, useMemo, useState } from 'react';
import type { Fix } from '../domain/tripProgress';
import { serverOffset, serverOffsetConfirmed } from '../data/appClock';
import { CLOCK_SKEW_IGNORE_MS } from '../domain/serverClock';

export type GpsState = 'off' | 'asking' | 'on' | 'denied' | 'unsupported' | 'failed';

/**
 * A fix as received: its age then, its age on the phone's own clock (wallAgeMs), when it arrived on the phone's steady
 * clock, and whether the clock correction used then had been confirmed by a live Worker answer on this page.
 */
export interface ReceivedFix { lat: number; lon: number; accuracyM: number; ageMs: number; wallAgeMs?: number; receivedMono: number; offsetConfirmed?: boolean }

const mono = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * The fix stamped on Dale's clock (the one the timetable is read with) from its real age: its age when it arrived plus the
 * time since on the steady clock, so the phone fixing its own time, forward or back, never makes it look newer or older
 * than it is (Codex and Greptile reviews of #455). The steady clock can pause while the phone sleeps (WebKit bug 225610),
 * so a fix is never held across a hidden page: usePhoneFix drops it and waits for a fresh one.
 */
export function fixOnAppClock(r: ReceivedFix, now: number, monoNow: number, offsetMs = 0, offsetConfirmed = false): Fix {
  // A fix read with a correction no live Worker answer had confirmed (none yet, or one saved on an earlier visit) is read
  // again, once, with the confirmed correction. Any other fix keeps the age it was given on arrival, so a later clock
  // change never makes an old fix look new (CodeRabbit, Greptile and Neon reviews of #455).
  const ageMs = !r.offsetConfirmed && offsetConfirmed && r.wallAgeMs !== undefined ? fixAge(r.wallAgeMs, offsetMs) : r.ageMs;
  return { lat: r.lat, lon: r.lon, accuracyM: r.accuracyM, at: now - ageMs - Math.max(0, monoNow - r.receivedMono) };
}

/**
 * A fix's age from its age on the phone's own clock. Its time may be on the phone clock or, on Android, on satellite time
 * (the right time), so the age is the smaller of the two readings, never below zero. Only readings that are not well in the
 * future count: on a fast phone a fix on its own clock reads far below zero on the corrected clock, and taking that would
 * make a 9-second-old fix look brand new (Codex review of #455).
 */
function fixAge(wallAgeMs: number, offsetMs: number): number {
  const ages = [wallAgeMs, wallAgeMs + offsetMs].filter((a) => a >= -CLOCK_SKEW_IGNORE_MS);
  return ages.length ? Math.max(0, Math.min(...ages)) : 0;
}

/**
 * A position as received. Its time may be on the phone clock or, on Android, on satellite time (the right time), so its age
 * is the smaller of the two readings, never below zero: a fresh fix never looks old on a fast or slow phone (verify run and
 * Codex review of #455). `offsetMs` is Dale's clock correction and `offsetConfirmed` whether a live Worker answer on this
 * page confirmed it. A fix queued before the phone was set back cannot slip in
 * as new: watchPhoneFix drops fixes while the page is hidden and ignores anything from an earlier watch (Codex review of #455).
 */
export function receiveFix(pos: Pick<GeolocationPosition, 'coords' | 'timestamp'>, wallNow: number, monoNow: number, offsetMs = 0, offsetConfirmed = false): ReceivedFix {
  const wallAgeMs = wallNow - (pos.timestamp || wallNow);
  return { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracyM: pos.coords.accuracy, ageMs: fixAge(wallAgeMs, offsetMs), wallAgeMs, receivedMono: monoNow, offsetConfirmed };
}

type Geo = Pick<Geolocation, 'watchPosition' | 'clearWatch'> & Partial<Pick<Geolocation, 'getCurrentPosition'>>;
type Doc = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

/**
 * Watches the phone's position while the page is shown. While it is hidden the phone may sleep, and then neither clock can
 * say how old a held fix is (the steady clock pauses, and the wall clock can be set back on waking), so a hidden page drops
 * the fix. On return the watch starts again asking for a new position only (no cached one), and anything still queued by
 * the old watch is ignored (Codex reviews of #455). Returns the stop function.
 * `quick`: the exact position can take many seconds, longest on a computer, so a rougher one is asked for beside it and used only
 * until the exact one comes. Its own accuracy still says whether it is good enough. Only for a screen that keeps watching.
 */
export function watchPhoneFix(geo: Geo, doc: Doc, onFix: (fix: ReceivedFix | undefined) => void, onError: (e: GeolocationPositionError) => void, quick = false): () => void {
  let id: number | undefined;
  let generation = 0;
  const start = (maximumAge: number) => {
    const mine = ++generation;
    let found = false;
    const take = (pos: GeolocationPosition) => {
      if (mine !== generation || doc.visibilityState === 'hidden') return;
      onFix(receiveFix(pos, Date.now(), mono(), serverOffset(), serverOffsetConfirmed()));
    };
    if (quick && maximumAge) geo.getCurrentPosition?.(pos => { if (!found) take(pos); }, () => {}, { enableHighAccuracy: false, maximumAge: 30_000, timeout: 10_000 });
    id = geo.watchPosition(
      (pos) => { found = true; take(pos); },
      (e) => { if (mine === generation && doc.visibilityState !== 'hidden') onError(e); },
      { enableHighAccuracy: true, maximumAge, timeout: 30_000 },
    );
  };
  const stop = () => {
    generation++;
    if (id !== undefined) geo.clearWatch(id);
    id = undefined;
  };
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') {
      stop();
      onFix(undefined);
    } else if (id === undefined) {
      start(0);
    }
  };
  if (doc.visibilityState !== 'hidden') start(10_000);
  doc.addEventListener('visibilitychange', onVisibility);
  return () => { stop(); doc.removeEventListener('visibilitychange', onVisibility); };
}

/** A new `attempt` starts the watch over, for a rider who has just turned location on. `quick`: see watchPhoneFix. */
export function usePhoneFix(enabled: boolean, now: number, attempt = 0, quick = false): { phone?: Fix; gps: GpsState } {
  const [received, setReceived] = useState<ReceivedFix | undefined>();
  const [gps, setGps] = useState<GpsState>(enabled ? 'asking' : 'off');
  useEffect(() => {
    if (!enabled) { setGps('off'); return; }
    if (typeof navigator === 'undefined' || !navigator.geolocation) { setGps('unsupported'); return; }
    setGps('asking');
    // The fix's own age is kept (a cached or delayed fix is not "now").
    const stop = watchPhoneFix(navigator.geolocation, document, (fix) => { if (fix) setGps('on'); setReceived(fix); },
      (e) => setGps(e.code === e.PERMISSION_DENIED ? 'denied' : 'failed'), quick);
    return () => { stop(); setReceived(undefined); };
  }, [enabled, attempt, quick]);
  const phone = useMemo(() => received && fixOnAppClock(received, now, mono(), serverOffset(), serverOffsetConfirmed()), [received, now]);
  return { phone, gps };
}
