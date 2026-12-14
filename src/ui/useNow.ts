import { useEffect, useMemo, useState } from 'react';
import { noteWallClock, onServerClockChange, serverNow, serverOffset } from '../data/appClock';
import { pinnedAppTime } from '../data/pinnedTime';

/** `?now=2026-11-04T07:50` pins the clock (New York wall time) for demos and tests. Otherwise the phone clock, moved
 * to match Dale's Worker when the phone is set more than 10 seconds off (see data/appClock.ts). */
export function useNow(tz: string, intervalMs = 30_000): number {
  const pinned = useMemo(() => pinnedAppTime(location.search, tz), [tz]);
  const [now, setNow] = useState(() => pinned ?? Date.now());
  const [, setOffset] = useState(serverOffset);
  // A new correction also takes a fresh phone reading, so a phone that fixed its own clock never shows the old time (CodeRabbit).
  useEffect(() => onServerClockChange(() => { setOffset(serverOffset()); if (pinned === undefined) setNow(Date.now()); }), [pinned]);
  useEffect(() => {
    if (pinned !== undefined) return;
    let id: ReturnType<typeof setInterval> | undefined;
    const visible = () => {
      clearInterval(id);
      document.documentElement.dataset.pageVisible = document.visibilityState === 'hidden' ? 'false' : 'true';
      if (document.visibilityState === 'hidden') return;
      const tick = () => { noteWallClock(); setNow(Date.now()); };
      tick();
      id = setInterval(tick, intervalMs);
    };
    document.addEventListener('visibilitychange', visible); visible();
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', visible); };
  }, [pinned, intervalMs]);
  return pinned ?? serverNow(now);
}
