import { liveApiUrl } from '../domain/liveBus';
import {
  freshTrainReading, LIVE_TRAINS_MAX_AGE_MS, LIVE_TRAINS_MAX_BYTES, LIVE_TRAINS_PATH, liveTrainKey, parseLiveTrains, trainMarks, trainNumber, unavailableTrains,
  type LiveTrain, type LiveTrainPacket,
} from '../domain/liveTrains';
import { createLiveRailLoader, type LiveRailPage } from './liveRailLoader';

export interface LiveTrainsSnapshot {
  readonly state: LiveTrainPacket['state'];
  readonly feedAt: number | null;
  /** `trainMarks`: a trip search runs again when this changes, not at every reading. */
  readonly marks: string;
  train(number: string, serviceDate: string): LiveTrain | undefined;
}
function snapshot(packet: LiveTrainPacket | undefined, now: () => number): LiveTrainsSnapshot {
  const byKey = new Map(packet?.trains.map(train => [liveTrainKey(train.n, train.d), train]));
  const marks = trainMarks(packet?.trains ?? []);
  const live = () => packet?.state === 'live' && freshTrainReading(packet, now());
  return {
    get state() { return live() ? 'live' : 'unavailable'; },
    feedAt: packet?.feedAt ?? null,
    get marks() { return live() ? marks : ''; },
    train(number, serviceDate) {
      const n = trainNumber(number);
      return n && live() ? byKey.get(liveTrainKey(n, serviceDate)) : undefined;
    },
  };
}

export function createLiveTrainsLoader(api: string | undefined, page?: LiveRailPage, request = fetch) {
  return createLiveRailLoader<LiveTrainPacket, LiveTrainsSnapshot>({
    path: LIVE_TRAINS_PATH, maxBytes: LIVE_TRAINS_MAX_BYTES, parse: parseLiveTrains, snapshot,
    freshUntil: (packet, now) => packet.state === 'live' && freshTrainReading(packet, now)
      ? Math.min(packet.feedAt, packet.receivedAt) + LIVE_TRAINS_MAX_AGE_MS : undefined,
    unavailable: packet => unavailableTrains(packet.state === 'live' ? packet : undefined),
  }, api, page, request);
}

// Import this module with import() from the Train cards when they need live times.
export const subscribeLiveTrains = createLiveTrainsLoader(
  liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV), globalThis.document,
);
