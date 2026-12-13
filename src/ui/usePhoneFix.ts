// The rider's own phone position, shared by ride mode (StripMap) and the home map (#101). Opt-in only: it runs
// only while `enabled` (the rider tapped to turn it on) and the screen using it is open. The position stays in
// memory on this phone; nothing is stored, logged or sent.
import { useEffect, useMemo, useState } from 'react';
import type { Fix } from '../domain/tripProgress';

export type GpsState = 'off' | 'asking' | 'on' | 'denied' | 'unsupported' | 'failed';

/** A fix as received: its age then, and when it arrived on the phone's steady clock and on its wall clock. */
export interface ReceivedFix { lat: number; lon: number; accuracyM: number; ageMs: number; receivedMono: number; receivedWall: number }

const mono = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * The fix stamped on Dale's clock (the one the timetable is read with) from its real age: its age when it arrived plus the
 * time since, so a clock correction never makes it look newer than it is (Codex and Greptile reviews of #455). The time
 * since is the longer of the steady clock and the wall clock: the steady clock can pause while the phone sleeps (WebKit
 * bug 225610), and the wall clock jumps back when the phone fixes its own time. Either way the fix never looks fresher.
 */
export function fixOnAppClock(r: ReceivedFix, now: number, monoNow: number, wallNow: number): Fix {
  return { lat: r.lat, lon: r.lon, accuracyM: r.accuracyM, at: now - r.ageMs - Math.max(0, monoNow - r.receivedMono, wallNow - r.receivedWall) };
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
      (pos) => { setGps('on'); setReceived({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracyM: pos.coords.accuracy, ageMs: Math.max(0, Date.now() - (pos.timestamp || Date.now())), receivedMono: mono(), receivedWall: Date.now() }); },
      (e) => setGps(e.code === e.PERMISSION_DENIED ? 'denied' : 'failed'),
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 30_000 },
    );
    return () => { navigator.geolocation.clearWatch(id); setReceived(undefined); };
  }, [enabled]);
  const phone = useMemo(() => received && fixOnAppClock(received, now, mono(), Date.now()), [received, now]);
  return { phone, gps };
}
