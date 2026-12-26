import { liveApiUrl } from '../domain/liveBus';
import {
  currentPathRow, freshPathReading, LIVE_PATH, LIVE_PATH_MAX_AGE_MS, LIVE_PATH_MAX_BYTES, parseLivePath, unavailablePath,
  type LivePathPacket, type PathArrival,
} from '../domain/livePath';
import { createLiveRailLoader, type LiveRailPage } from './liveRailLoader';

export interface LivePathSnapshot {
  readonly state: LivePathPacket['state'];
  readonly receivedAt: number | null;
  readonly trains: readonly PathArrival[];
}

function snapshot(packet: LivePathPacket | undefined, now: () => number): LivePathSnapshot {
  const live = (at: number) => packet?.state === 'live' && freshPathReading(packet, at);
  return {
    get state() { return live(now()) ? 'live' : 'unavailable'; },
    receivedAt: packet?.receivedAt ?? null,
    get trains() {
      const at = now();
      return live(at) ? packet?.trains.filter(train => currentPathRow(train, at)) ?? [] : [];
    },
  };
}

export function createLivePathLoader(api: string | undefined, page?: LiveRailPage, request = fetch) {
  return createLiveRailLoader<LivePathPacket, LivePathSnapshot>({
    path: LIVE_PATH, maxBytes: LIVE_PATH_MAX_BYTES, parse: parseLivePath, snapshot,
    freshUntil: (packet, now) => packet.state === 'live' && freshPathReading(packet, now)
      ? packet.receivedAt + LIVE_PATH_MAX_AGE_MS : undefined,
    madeAt: packet => packet.receivedAt,
    unavailable: packet => unavailablePath(packet.state === 'live' ? packet : undefined),
  }, api, page, request);
}

// Load with import() only when a screen needs live PATH times.
export const subscribeLivePath = createLivePathLoader(
  liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV), globalThis.document,
);
