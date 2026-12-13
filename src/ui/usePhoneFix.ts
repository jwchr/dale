// The rider's own phone position, shared by ride mode (StripMap) and the home map (#101). Opt-in only: it runs
// only while `enabled` (the rider tapped to turn it on) and the screen using it is open. The position stays in
// memory on this phone; nothing is stored, logged or sent.
import { useEffect, useMemo, useState } from 'react';
import type { Fix } from '../domain/tripProgress';

export type GpsState = 'off' | 'asking' | 'on' | 'denied' | 'unsupported' | 'failed';

/** A fix as received: its age then, and when it arrived on the phone's steady clock. */
export interface ReceivedFix { lat: number; lon: number; accuracyM: number; ageMs: number; receivedMono: number }

const mono = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * The fix stamped on Dale's clock (the one the timetable is read with) from its real age: its age when it arrived plus the
 * time since on the steady clock, so the phone fixing its own time, forward or back, never makes it look newer or older
 * than it is (Codex and Greptile reviews of #455). The steady clock can pause while the phone sleeps (WebKit bug 225610),
 * so a fix is never held across a hidden page: usePhoneFix drops it and waits for a fresh one.
 */
export function fixOnAppClock(r: ReceivedFix, now: number, monoNow: number): Fix {
  return { lat: r.lat, lon: r.lon, accuracyM: r.accuracyM, at: now - r.ageMs - Math.max(0, monoNow - r.receivedMono) };
}

export function usePhoneFix(enabled: boolean, now: number): { phone?: Fix; gps: GpsState } {
  const [received, setReceived] = useState<ReceivedFix | undefined>();
  const [gps, setGps] = useState<GpsState>(enabled ? 'asking' : 'off');
  useEffect(() => {
    if (!enabled) { setGps('off'); return; }
    if (typeof navigator === 'undefined' || !navigator.geolocation) { setGps('unsupported'); return; }
    setGps('asking');
    const id = navigator.geolocation.watchPosition(
      // The fix's own age is kept (a cached or delayed fix is not "now").
      // A fix that lands while the page is hidden is not kept either (see below); the next one after the rider returns is.
      (pos) => { if (document.visibilityState === 'hidden') return; setGps('on'); setReceived({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracyM: pos.coords.accuracy, ageMs: Math.max(0, Date.now() - (pos.timestamp || Date.now())), receivedMono: mono() }); },
      (e) => setGps(e.code === e.PERMISSION_DENIED ? 'denied' : 'failed'),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
    );
    // While the page is hidden the phone may sleep, and then neither clock can say how old the held fix is (the steady
    // clock pauses, and the wall clock can be set back on waking). So a hidden page drops it, and the next fresh fix from
    // the watch replaces it (Codex review of #455).
    const onHidden = () => { if (document.visibilityState === 'hidden') setReceived(undefined); };
    document.addEventListener('visibilitychange', onHidden);
    return () => { navigator.geolocation.clearWatch(id); document.removeEventListener('visibilitychange', onHidden); setReceived(undefined); };
  }, [enabled]);
  const phone = useMemo(() => received && fixOnAppClock(received, now, mono()), [received, now]);
  return { phone, gps };
}
