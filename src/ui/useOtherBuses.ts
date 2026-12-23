import { useEffect, useState } from 'react';
import type { Dataset } from '../domain/types';
import { BUSES_PATH, readCorridorBuses, type CorridorBus } from '../domain/corridorBuses';
import { liveApiUrl } from '../domain/liveBus';
import { DEFAULT_TIMING } from '../domain/lock';
import { serverNow } from '../data/appClock';

const API = liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV);
const EVERY_MS = 30_000;

export interface OtherBuses { buses: CorridorBus[]; source: string; newestAt: number }

/** Every other reporting bus on Dale's routes, for the map: asked every 30 seconds while the page is in view.
 *  The rider's own bus (`ownTrip`) is left out, and so is any report older than the app's stale limit. */
export function useOtherBuses(ds: Dataset | undefined, ownTrip: string | undefined): OtherBuses | undefined {
  const enabled = !!API && !!ds && !ds.meta.demo && ds.meta.realtime?.provider === 'njt-bus-g2';
  const [answer, setAnswer] = useState<{ source: string; buses: CorridorBus[] }>();
  const [, tick] = useState(0);
  useEffect(() => {
    setAnswer(undefined);
    if (!enabled || !API) return;
    let stopped = false, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    const visible = () => document.visibilityState !== 'hidden';
    async function poll() {
      clearTimeout(next);
      if (stopped || !visible()) return;
      ctl?.abort(); const controller = new AbortController(); ctl = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(new URL(BUSES_PATH, API), { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        const packet = response.ok ? readCorridorBuses(await response.json()) : undefined;
        if (!stopped && packet) setAnswer({ source: packet.source, buses: packet.buses });
      } catch { /* The last answer ages out by itself; an error never renews it. */ }
      finally { clearTimeout(timeout); if (!stopped) { tick(n => n + 1); next = setTimeout(() => void poll(), EVERY_MS); } }
    }
    const wake = () => { if (visible()) void poll(); };
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => { stopped = true; clearTimeout(next); ctl?.abort(); document.removeEventListener('visibilitychange', wake); };
  }, [enabled]);
  if (!enabled || !answer) return undefined;
  // Dale's corrected clock, so a phone that runs fast or slow does not hide fresh reports.
  const now = serverNow(Date.now()), buses = answer.buses.filter(b => b.trip !== ownTrip && now - b.observedAt <= DEFAULT_TIMING.staleAfterMs);
  return buses.length ? { buses, source: answer.source, newestAt: Math.max(...buses.map(b => b.observedAt)) } : undefined;
}
