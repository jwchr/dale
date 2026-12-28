import { useEffect, useRef, useState } from 'react';
import { clockSample, liveNow, noteServerClock } from '../data/appClock';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { departureKey, MAX_DEPARTURE_QUERIES, parseDepartureBatch, type DepartureBatch, type DepartureRequest } from '../domain/liveDepartures';
import { onlyByCorrection } from '../domain/holidayCorrections';
import type { Dataset } from '../domain/types';
import { remember } from './useRide';

/** `carried`: an older answer kept for the rows it covers while the new request is on its way. */
type Result = { key: string; state: 'checking' | 'available' | 'unavailable'; batch?: DepartureBatch; carried?: boolean };
/** `requested`: the rows this request asks about. A row past the request cap is never "checking" (Greptile review of #463). */
export type LiveDepartures = Result & { requested: ReadonlySet<string> };

export function useLiveDepartures(ds: Dataset, requests: DepartureRequest[], api: string | undefined, now: number): LiveDepartures | undefined {
  const enabled = !ds.meta.demo && !ds.meta.transcribed && ds.meta.realtime?.provider === 'njt-bus-g2';
  const clock = useRef(now); clock.current = now;
  const askable = requests.filter(q => !onlyByCorrection(ds, q.tripId, q.serviceDate));
  const queries = [...new Map(askable.map(q => [departureKey(q), q])).values()].slice(0, MAX_DEPARTURE_QUERIES);
  const key = JSON.stringify(queries);
  const [result, setResult] = useState<(Result & { api: string; ds: Dataset })>();
  useEffect(() => {
    if (!enabled || !api || !queries.length) {
      setResult(undefined);
      return;
    }
    const source = api;
    // Only the newest request may set the result or schedule the next one, so a request aborted when the app was
    // hidden cannot show "unavailable" after a quick return, or block the fresh request on return (Neon).
    let stopped = false, active: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    const visible = () => document.visibilityState !== 'hidden';
    async function poll() {
      if (stopped || active || !visible()) return;
      const ctl = new AbortController(); active = ctl;
      const timeout = setTimeout(() => ctl.abort(), 12_000);
      try {
        const url = new URL('/v1/departures', source); url.searchParams.set('q', key);
        const sentAt = clockSample();
        const response = await fetch(url, { signal: ctl.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        if (!response.ok) throw new Error('Live arrivals unavailable');
        // Calibrate when the headers arrive, before the body, so a slow body is not taken for a slow phone clock (CodeRabbit).
        noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt);
        const payload: unknown = await response.json();
        // Judge the answer at the moment its body finished arriving, not when the headers came (Codex review of #455).
        const renderedAt = liveNow(clock.current);
        const batch = parseDepartureBatch(payload, ds, queries, renderedAt);
        // A bus opened from the list then keeps the speed its last reports already gave (Jeff, Dec 28, 2026).
        for (const { gps } of batch.items) if (gps) remember(gps.tripInstanceId, [gps]);
        if (active === ctl) setResult({ api: source, ds, key, state: 'available', batch });
      } catch { if (active === ctl) setResult({ api: source, ds, key, state: 'unavailable' }); }
      finally {
        clearTimeout(timeout);
        if (active === ctl) { active = undefined; next = setTimeout(() => void poll(), 30_000); }
      }
    }
    const halt = () => { clearTimeout(next); active?.abort(); active = undefined; };
    const onVisibility = () => { halt(); void poll(); };
    document.addEventListener('visibilitychange', onVisibility); void poll();
    return () => { stopped = true; halt(); document.removeEventListener('visibilitychange', onVisibility); };
  }, [enabled, api, ds, key]);
  if (!enabled) return undefined;
  const requested = new Set(queries.map(departureKey));
  if (!api || (requests.length && !queries.length)) return { key, state: 'unavailable', requested };
  if (queries.length && result?.api === api && result.ds === ds) {
    if (result.key === key) return { key, state: result.state, batch: result.batch, requested };
    if (result.batch) {
      // Carry forward only exact trip/date/stop matches. Consumers still apply the original source age.
      const items = result.batch.items.filter(item => requested.has(departureKey(item.query)));
      if (items.length) return { key, state: 'available', batch: { ...result.batch, items }, carried: true, requested };
    }
  }
  return { key, state: 'checking', requested };
}
