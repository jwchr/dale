import { useEffect, useState } from 'react';
import { clockSample, liveNow, noteServerClock } from '../data/appClock';
import { pinnedAppTime } from '../data/pinnedTime';
import { FLEET2_PATH, FLEET_LIMIT_MS, FLEET_PATH, readFleet2, readAnyFleet, type FleetPacket2 } from '../domain/fleet';
import { isFreshFleetFix } from '../domain/fleetMotion';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';

const EVERY_MS = 15_000;

export function useFleet(api: string | undefined, now: number): {
  packet?: FleetPacket2; previous?: FleetPacket2; state: 'loading' | 'live' | 'none';
} {
  const [answer, setAnswer] = useState<{ api: string; packet?: FleetPacket2; previous?: FleetPacket2 }>();
  const [tick, refreshAge] = useState(0);
  useEffect(() => {
    setAnswer(undefined);
    if (!api) return;
    let stopped = false, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    let path = FLEET2_PATH;
    const visible = () => !document.hidden;
    async function poll() {
      if (!api || stopped || !visible()) return;
      const controller = new AbortController(); ctl = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      const sentAt = clockSample();
      const read = (from = path) => fetch(new URL(from, api), { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
      let answerSentAt = sentAt;
      let packet: FleetPacket2 | undefined;
      try {
        let response = await read();
        if (path === FLEET2_PATH && response.status === 404) {
          controller.signal.throwIfAborted();
          // Keep the older list only once it answers: a Worker that is still starting returns 404 for both.
          answerSentAt = clockSample();
          response = await read(FLEET_PATH);
          if (response.ok) path = FLEET_PATH;
        }
        if (response.ok) {
          noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), answerSentAt);
          const value: unknown = await response.json();
          packet = path === FLEET2_PATH ? readFleet2(value) : readAnyFleet(value);
          controller.signal.throwIfAborted();
        }
      } catch { packet = undefined; }
      finally { clearTimeout(timeout); }
      if (stopped || ctl !== controller || !visible()) return;
      // A failed read does not renew the prior packet's source time. A valid empty packet replaces it.
      const current = packet;
      setAnswer(old => current ? { api, packet: current, previous: old?.packet } : old ?? { api });
      next = setTimeout(() => void poll(), Math.max(0, EVERY_MS - (performance.now() - sentAt.mono)));
    }
    const halt = () => { clearTimeout(next); ctl?.abort(); ctl = undefined; };
    const wake = () => { halt(); if (visible()) { refreshAge(n => n + 1); void poll(); } };
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => { stopped = true; halt(); document.removeEventListener('visibilitychange', wake); };
  }, [api]);

  // liveNow uses the same serverNow correction as the corridor map and also honors the pinned app clock.
  const time = liveNow(now);
  const candidate = answer?.api === api ? answer?.packet : undefined;
  const newest = Math.max(-Infinity, ...Object.values(candidate?.sources ?? {}).map(source => source.sourceAt));
  const packet = candidate && isFreshFleetFix(newest, time) ? candidate : undefined;
  useEffect(() => {
    if (!packet || document.hidden || pinnedAppTime(location.search, 'America/New_York') !== undefined) return;
    const time = liveNow(now);
    let expires = newest + FLEET_LIMIT_MS + 1;
    for (const vehicle of packet.vehicles) {
      if (isFreshFleetFix(vehicle.at, time)) expires = Math.min(expires, vehicle.at + FLEET_LIMIT_MS + 1);
    }
    const timer = setTimeout(() => refreshAge(n => n + 1), Math.max(0, expires - time));
    return () => clearTimeout(timer);
  }, [packet, newest, now, tick]);

  const state = packet?.vehicles.some(vehicle => isFreshFleetFix(vehicle.at, time)) ? 'live'
    : api && answer?.api !== api ? 'loading' : 'none';
  return { packet, previous: packet ? answer?.previous : undefined, state };
}
