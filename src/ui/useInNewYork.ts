// D97: whether this phone is in New York, read only when the rider already lets Dale use their location (it never asks).
// Only the yes or no is kept, in memory; the place itself is not stored, logged or sent.
import { useEffect, useRef, useState } from 'react';
import { inNewYork } from '../domain/inNewYork';

const RECHECK_MS = 5 * 60_000;
/** A little longer than the recheck, so a routine recheck never blinks the answer it is about to repeat. */
const STALE_MS = RECHECK_MS + 30_000;

export function useInNewYork(enabled: boolean): boolean {
  const [inside, setInside] = useState(false);
  const answeredAt = useRef(0);
  useEffect(() => {
    if (!enabled || !navigator.geolocation || !navigator.permissions) return;
    // Back on the screen after a while: an old answer is dropped, not shown until the new one arrives.
    const dropOld = () => { if (Date.now() - answeredAt.current > STALE_MS) setInside(false); };
    dropOld();
    let stopped = false, reading = 0, permission: PermissionStatus | undefined;
    const read = () => {
      if (stopped || document.visibilityState === 'hidden') return;
      dropOld();
      const id = ++reading, answer = (yes: boolean) => { if (stopped || id !== reading) return; answeredAt.current = Date.now(); setInside(yes); };
      if (permission?.state !== 'granted') { answer(false); return; }
      navigator.geolocation.getCurrentPosition(({ coords }) => answer(inNewYork(coords.latitude, coords.longitude, coords.accuracy)),
        () => answer(false), { enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 });
    };
    navigator.permissions.query({ name: 'geolocation' }).then(status => {
      if (stopped) return;
      permission = status; status.addEventListener('change', read); read();
    }, () => undefined);
    const timer = setInterval(read, RECHECK_MS);
    document.addEventListener('visibilitychange', read);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', read); permission?.removeEventListener('change', read); };
  }, [enabled]);
  return enabled && inside;
}
