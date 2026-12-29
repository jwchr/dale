import { useEffect, useMemo, useState } from 'react';
import { clockSample, liveNow, noteServerClock } from '../data/appClock';
import { pinnedAppTime } from '../data/pinnedTime';
import { FLEET2_PATH, FLEET3_PATH, FLEET_PATH, FLEET_START_PATH, readAnyFleet, type FleetPacket2 } from '../domain/fleet';
import { fleetFreshness, isFreshFleetFix } from '../domain/fleetMotion';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';

const EVERY_MS = 15_000;
/** With no answer for this long, the vehicles' speeds are no longer known. */
const LOST_MS = 60_000;

export function useFleet(api: string | undefined, now: number): {
  packet?: FleetPacket2; previous?: FleetPacket2; state: 'loading' | 'live' | 'none';
} {
  const [answer, setAnswer] = useState<{ api: string; packet?: FleetPacket2; previous?: FleetPacket2 }>();
  const [tick, refreshAge] = useState(0);
  useEffect(() => {
    setAnswer(undefined);
    if (!api) return;
    let stopped = false, ctl: AbortController | undefined, next: ReturnType<typeof setTimeout> | undefined, answeredAt = -Infinity;
    const visible = () => !document.hidden;
    async function poll() {
      if (!api || stopped || !visible()) return;
      const controller = new AbortController(); ctl = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      const sentAt = clockSample();
      const read = (from: string) => fetch(new URL(from, api), { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
      let answerSentAt = sentAt;
      let packet: FleetPacket2 | undefined;
      try {
        // The newer list is asked first every time, so a map left open across a Worker update picks up trains.
        // On opening, waking or after a silence it asks for the last two minutes too, so every vehicle starts out driving.
        const [newest, ...olders] = [...(sentAt.mono - answeredAt > LOST_MS ? [FLEET_START_PATH] : []), FLEET3_PATH, FLEET2_PATH, FLEET_PATH];
        let response = await read(newest!);
        for (const older of olders) {
          if (response.status !== 404) break;
          controller.signal.throwIfAborted();
          answerSentAt = clockSample();
          response = await read(older);
        }
        if (response.ok) {
          noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), answerSentAt);
          const value: unknown = await response.json();
          packet = readAnyFleet(value);
          controller.signal.throwIfAborted();
        }
      } catch { packet = undefined; }
      finally { clearTimeout(timeout); }
      if (stopped || ctl !== controller || !visible()) return;
      // A failed read does not renew the prior packet's source time. A valid empty packet replaces it.
      const current = packet;
      if (current) answeredAt = sentAt.mono;
      setAnswer(old => current ? { api, packet: current, previous: old?.packet } : old ?? { api });
      next = setTimeout(() => void poll(), Math.max(0, EVERY_MS - (performance.now() - sentAt.mono)));
    }
    const halt = () => { clearTimeout(next); ctl?.abort(); ctl = undefined; };
    const wake = () => { halt(); answeredAt = -Infinity; if (visible()) { refreshAge(n => n + 1); void poll(); } };
    document.addEventListener('visibilitychange', wake);
    void poll();
    return () => { stopped = true; halt(); document.removeEventListener('visibilitychange', wake); };
  }, [api]);

  // liveNow uses the same serverNow correction as the corridor map and also honors the pinned app clock.
  const time = liveNow(now);
  const candidate = answer?.api === api ? answer?.packet : undefined;
  const freshness = candidate && fleetFreshness(candidate, time);
  const shown = Boolean(freshness), stale = freshness?.stale.join() ?? '';
  // The same object while nothing has aged out, so the map prepares motion only on a real change.
  const packet = useMemo(() => !candidate || !shown ? undefined
    : stale ? { ...candidate, vehicles: candidate.vehicles.filter(vehicle => !stale.split(',').includes(vehicle.kind)) } : candidate,
  [candidate, shown, stale]);
  useEffect(() => {
    if (!candidate || document.hidden || pinnedAppTime(location.search, 'America/New_York') !== undefined) return;
    const time = liveNow(now);
    const expires = fleetFreshness(candidate, time)?.expires;
    if (expires === undefined) return;
    const timer = setTimeout(() => refreshAge(n => n + 1), Math.max(0, expires - time));
    return () => clearTimeout(timer);
  }, [candidate, now, tick]);

  const state = packet?.vehicles.some(vehicle => isFreshFleetFix(vehicle.at, time, vehicle.kind)) ? 'live'
    : api && answer?.api !== api ? 'loading' : 'none';
  return { packet, previous: packet ? answer?.previous : undefined, state };
}
