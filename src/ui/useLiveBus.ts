import { useEffect, useRef, useState } from 'react';
import { clockSample, liveNow, noteServerClock } from '../data/appClock';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { parseLiveSnapshot, LIVE_MAX_AGE_MS, type LiveBusSnapshot } from '../domain/liveBus';
import { onlyByCorrection } from '../domain/holidayCorrections';
import type { Dataset } from '../domain/types';
import type { BusSession, BusSessionEvent } from '../domain/busLock';
/** NJ Transit sends a new place about every 30 seconds. */
const EVERY_MS = 30_000;
/** Until a second report gives the bus a speed, ask sooner, so it starts moving on the map sooner; at most this many times. */
const FIRST_MS = 10_000, FIRST_ASKS = 6;
export type LiveRequestState = 'checking' | 'available' | 'missing' | 'ambiguous' | 'unreachable';

export function useLiveBus(ds: Dataset, session: BusSession | undefined, api: string | undefined, now: number, onEvent: (event: BusSessionEvent) => void) {
  const callback = useRef(onEvent), current = useRef(session), clock = useRef(now);
  callback.current = onEvent; current.current = session; clock.current = now;
  const [result, setResult] = useState<{ id: string; state: LiveRequestState; snapshot?: LiveBusSnapshot; judgedAt?: number }>();
  const isVisible = () => document.visibilityState !== 'hidden';
  const enabled = !!session && !ds.meta.demo && ds.meta.realtime?.provider === 'njt-bus-g2' && !!api && !['left', 'ended'].includes(session.phase);
  useEffect(() => {
    if (!enabled || !session || !api) return;
    let stopped = false, running = false, asked = 0, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    const id = session.id, trip = session.departure.tripId, date = session.departure.serviceDate, instance = session.departure.tripInstanceId;
    if (onlyByCorrection(ds, trip, date)) { setResult({ id, state: 'missing' }); return; }
    setResult({ id, state: 'checking' });
    async function poll() {
      if (stopped || running || !isVisible()) return;
      running = true;
      const request = ctl = new AbortController();
      let timedOut = false, reached = false;
      // Counted here, because the session shows this answer's reports only once React has drawn it.
      const reports = new Set(current.current?.history.map(p => p.observedAt));
      const timeout = setTimeout(() => { timedOut = true; request.abort(); }, 12_000);
      try {
        const url = new URL('/v1/live', api);
        url.searchParams.set('trip', trip); url.searchParams.set('date', date);
        if (current.current?.lock.vehicleId) url.searchParams.set('vehicle', current.current.lock.vehicleId);
        const sentAt = clockSample();
        const response = await fetch(url, { signal: request.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        // Dale answered: from here an error reply (such as the Worker's 503 "Live feed unavailable") or an unusable
        // body is a data gap, not a lost connection (Codex review on #445).
        reached = true;
        if (!response.ok) throw new Error('Live feed unavailable');
        // Learn the Worker's clock first, so a phone set minutes off still judges this answer's age correctly. This runs
        // when the headers arrive, before the body, so a slow body is not taken for a slow phone clock (CodeRabbit).
        noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt);
        const payload: unknown = await response.json();
        request.signal.throwIfAborted();
        // Judge the answer at the moment its body finished arriving, not when the headers came (Codex review of #455).
        const renderedAt = liveNow(clock.current);
        const snapshot = parseLiveSnapshot(payload, ds, trip, date, renderedAt);
        // The response can arrive between displayed clock ticks. After protocol validation,
        // use its receipt as the same conservative age bound as home departure evidence.
        // Keep the original source timestamps and the validator's future-time limit intact.
        const now = Math.max(renderedAt, snapshot.receivedAt);
        if (stopped || current.current?.id !== id) return;
        const fresh = snapshot.vehicles.state === 'ok' && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS;
        const points = fresh ? snapshot.observations.filter((p) => now - p.observedAt <= LIVE_MAX_AGE_MS && p.observedAt <= now) : [];
        const exact = points.filter((p) => p.tripInstanceId === instance);
        const unique = new Set(exact.map((p) => p.vehicleId)).size <= 1;
        const state: LiveRequestState = !unique ? 'ambiguous' : exact.length ? 'available' : 'missing';
        callback.current({ type: 'feed_status', tripInstanceId: instance, state: state === 'available' ? 'ok' : state, now });
        if (unique) {
          // Existing lock logic handles an explicit replacement or our vehicle moving onto another trip.
          const ordered = points.filter((p) => p.tripInstanceId === instance || p.vehicleId === current.current?.lock.vehicleId).sort((a, b) => a.observedAt - b.observedAt);
          for (const obs of ordered) { reports.add(obs.observedAt); callback.current({ type: 'observation', obs, source: 'official', receivedAt: now }); }
        }
        if (snapshot.updates.state === 'ok' && snapshot.updatedAt && snapshot.updatedAt <= now && now - snapshot.updatedAt <= LIVE_MAX_AGE_MS
          && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS && snapshot.skippedStops.length) {
          callback.current({ type: 'official_skips', tripInstanceId: instance, indices: snapshot.skippedStops, observedAt: snapshot.updatedAt, now });
        }
        if (snapshot.updates.state === 'ok' && snapshot.cancelledAt && snapshot.cancelledAt <= now && now - snapshot.cancelledAt <= LIVE_MAX_AGE_MS && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS) {
          callback.current({ type: 'official_cancellation', tripInstanceId: instance, observedAt: snapshot.cancelledAt, now });
        }
        setResult({ id, state, snapshot, judgedAt: now });
      } catch {
        if (!stopped && current.current?.id === id && isVisible() && (!request.signal.aborted || timedOut)) {
          // A timeout while the body is still arriving is a lost connection too (Neon Dec12 h).
          const state = reached && !timedOut ? 'missing' : 'unreachable';
          callback.current({ type: 'feed_status', tripInstanceId: instance, state, now: clock.current });
          setResult({ id, state });
        }
      } finally {
        clearTimeout(timeout); running = false;
        if (!stopped && isVisible()) {
          const waiting = reports.size === 1 && asked++ < FIRST_ASKS;
          next = setTimeout(() => void poll(), waiting ? FIRST_MS : EVERY_MS);
        }
      }
    }
    const visible = () => { clearTimeout(next); if (!isVisible()) ctl?.abort(); else void poll(); };
    document.addEventListener('visibilitychange', visible);
    void poll();
    return () => { stopped = true; clearTimeout(next); ctl?.abort(); document.removeEventListener('visibilitychange', visible); };
  }, [enabled, session?.id, ds, api]);
  return enabled && result?.id === session?.id ? result : undefined;
}
