import { useEffect, useState } from 'react';
import { clockSample, liveNow, noteServerClock } from '../data/appClock';
import { pinnedAppTime } from '../data/pinnedTime';
import { FLEET_MAX_AGE_MS, FLEET_PATH, readFleet, type FleetPacket } from '../domain/fleet';
import { isFreshFleetFix } from '../domain/fleetMotion';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';

const EVERY_MS = 15_000;

export function useFleet(api: string | undefined, now: number): {
  packet?: FleetPacket; previous?: FleetPacket; state: 'loading' | 'live' | 'none';
} {
  const [answer, setAnswer] = useState<{ api: string; packet?: FleetPacket; previous?: FleetPacket }>();
  const [tick, refreshAge] = useState(0);
  useEffect(() => {
    setAnswer(undefined);
    if (!api) return;
    let stopped = false, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined;
    const visible = () => !document.hidden;
    async function poll() {
      if (!api || stopped || !visible()) return;
      const controller = new AbortController(); ctl = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      const sentAt = clockSample();
      let packet: FleetPacket | undefined;
      try {
        const response = await fetch(new URL(FLEET_PATH, api), { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        if (response.ok) {
          noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt);
          packet = readFleet(await response.json());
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
  const packet = candidate && isFreshFleetFix(candidate.sourceAt, time) ? candidate : undefined;
  useEffect(() => {
    if (!packet || document.hidden || pinnedAppTime(location.search, 'America/New_York') !== undefined) return;
    const time = liveNow(now);
    let expires = packet.sourceAt + FLEET_MAX_AGE_MS + 1;
    for (const vehicle of packet.vehicles) {
      if (isFreshFleetFix(vehicle.at, time)) expires = Math.min(expires, vehicle.at + FLEET_MAX_AGE_MS + 1);
    }
    const timer = setTimeout(() => refreshAge(n => n + 1), Math.max(0, expires - time));
    return () => clearTimeout(timer);
  }, [packet, now, tick]);

  const state = packet?.vehicles.some(vehicle => isFreshFleetFix(vehicle.at, time)) ? 'live'
    : api && answer?.api !== api ? 'loading' : 'none';
  return { packet, previous: packet ? answer?.previous : undefined, state };
}
