import { useEffect, useRef, useState } from 'react';
import { departureKey, MAX_DEPARTURE_QUERIES, parseDepartureBatch, type DepartureBatch, type DepartureRequest } from '../domain/liveDepartures';
import type { Dataset } from '../domain/types';

type Result = { key: string; state: 'checking' | 'available' | 'unavailable'; batch?: DepartureBatch };

export function useLiveDepartures(ds: Dataset, requests: DepartureRequest[], api: string | undefined, now: number) {
  const enabled = !ds.meta.demo && !ds.meta.transcribed && ds.meta.realtime?.provider === 'njt-bus-g2';
  const clock = useRef(now); clock.current = now;
  const queries = [...new Map(requests.map(q => [departureKey(q), q])).values()].slice(0, MAX_DEPARTURE_QUERIES);
  const key = JSON.stringify(queries);
  const [result, setResult] = useState<(Result & { api: string; ds: Dataset })>();
  useEffect(() => {
    if (!enabled || !api || !queries.length) {
      setResult(undefined);
      return;
    }
    const source = api;
    let stopped = false, running = false, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    const visible = () => document.visibilityState !== 'hidden';
    async function poll() {
      if (stopped || running || !visible()) return;
      running = true; ctl = new AbortController(); const timeout = setTimeout(() => ctl?.abort(), 12_000);
      try {
        const url = new URL('/v1/departures', source); url.searchParams.set('q', key);
        const response = await fetch(url, { signal: ctl.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        if (!response.ok) throw new Error('Live arrivals unavailable');
        const batch = parseDepartureBatch(await response.json(), ds, queries, clock.current);
        if (!stopped && visible()) setResult({ api: source, ds, key, state: 'available', batch });
      } catch { if (!stopped && visible()) setResult({ api: source, ds, key, state: 'unavailable' }); }
      finally { clearTimeout(timeout); running = false; if (!stopped && visible()) next = setTimeout(() => void poll(), 30_000); }
    }
    const onVisibility = () => { clearTimeout(next); if (!visible()) ctl?.abort(); else void poll(); };
    document.addEventListener('visibilitychange', onVisibility); void poll();
    return () => { stopped = true; clearTimeout(next); ctl?.abort(); document.removeEventListener('visibilitychange', onVisibility); };
  }, [enabled, api, ds, key]);
  if (!enabled) return undefined;
  if (!api) return { key, state: 'unavailable' } satisfies Result;
  if (queries.length && result?.api === api && result.ds === ds) {
    if (result.key === key) return result;
    if (result.batch) {
      // Carry forward only exact trip/date/stop matches. Consumers still apply the original source age.
      const current = new Set(queries.map(departureKey));
      const items = result.batch.items.filter(item => current.has(departureKey(item.query)));
      if (items.length) return { key, state: 'available', batch: { ...result.batch, items } } satisfies Result;
    }
  }
  return { key, state: 'checking' } satisfies Result;
}
