import { liveApiUrl } from '../domain/liveBus';
import {
  freshTrainReading, LIVE_TRAINS_MAX_AGE_MS, LIVE_TRAINS_MAX_BYTES, LIVE_TRAINS_PATH, liveTrainKey, parseLiveTrains, trainNumber, unavailableTrains,
  type LiveTrain, type LiveTrainPacket,
} from '../domain/liveTrains';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { clockSample, liveNow, noteServerClock } from './appClock';

const POLL_MS = 30_000;
const TIMEOUT_MS = 8_000;

export interface LiveTrainsSnapshot {
  readonly state: LiveTrainPacket['state'];
  readonly feedAt: number | null;
  train(number: string, serviceDate: string): LiveTrain | undefined;
}
type Listener = (snapshot: LiveTrainsSnapshot) => void;

const now = () => liveNow(Date.now());
function snapshot(packet?: LiveTrainPacket): LiveTrainsSnapshot {
  const byKey = new Map(packet?.trains.map(train => [liveTrainKey(train.n, train.d), train]));
  const live = () => packet?.state === 'live' && freshTrainReading(packet, now());
  return {
    get state() { return live() ? 'live' : 'unavailable'; },
    feedAt: packet?.feedAt ?? null,
    train(number, serviceDate) {
      const n = trainNumber(number);
      return n && live() ? byKey.get(liveTrainKey(n, serviceDate)) : undefined;
    },
  };
}

export function createLiveTrainsLoader(api: string | undefined,
  page?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>, request = fetch) {
  const listeners = new Set<Listener>();
  let packet: LiveTrainPacket | undefined;
  let current = snapshot(), lastStart = -Infinity;
  let active: AbortController | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  const listening = () => !!api && listeners.size > 0 && !page?.hidden;

  function publish(answer?: LiveTrainPacket) {
    packet = answer;
    current = snapshot(answer);
    for (const listener of listeners) listener(current);
  }

  function tick() {
    clearTimeout(next);
    if (!listening()) {
      active?.abort();
      return;
    }
    let untilExpiry = Infinity;
    if (packet?.state === 'live') {
      const at = now();
      if (!freshTrainReading(packet, at)) {
        publish(unavailableTrains(packet));
      } else {
        untilExpiry = Math.min(packet.feedAt, packet.receivedAt) + LIVE_TRAINS_MAX_AGE_MS - at + 1;
      }
    }
    if (!listening()) return;
    const untilPoll = lastStart + POLL_MS - performance.now();
    const ready = !active && untilPoll <= 0;
    const delay = Math.min(active || ready ? Infinity : untilPoll, untilExpiry);
    if (Number.isFinite(delay)) next = setTimeout(tick, Math.max(1, delay));
    if (ready) void poll();
  }

  async function poll() {
    const controller = new AbortController();
    active = controller;
    lastStart = performance.now();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let answer: LiveTrainPacket | undefined;
    try {
      const sentAt = clockSample();
      const response = await request(new URL(LIVE_TRAINS_PATH, api), { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal });
      if (response.ok && !controller.signal.aborted) {
        noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt);
        const text = await response.text();
        if (text.length <= LIVE_TRAINS_MAX_BYTES) answer = parseLiveTrains(JSON.parse(text));
      }
    } catch { /* Keep the previous answer until it expires. */ }
    finally {
      clearTimeout(timeout);
      active = undefined;
      if (answer && !controller.signal.aborted && listening()) {
        // A server that just restarted can answer from an older saved copy, so times never step back.
        const older = answer.state === 'live' && packet?.state === 'live' && answer.feedAt < packet.feedAt;
        if (answer.state === 'unavailable' || (!older && freshTrainReading(answer, now()))) publish(answer);
      }
      tick();
    }
  }

  return (listener: Listener): (() => void) => {
    const subscription = (value: LiveTrainsSnapshot) => listener(value);
    listeners.add(subscription);
    if (listeners.size === 1) page?.addEventListener('visibilitychange', tick);
    subscription(current);
    tick();
    return () => {
      listeners.delete(subscription);
      if (listeners.size === 0) {
        page?.removeEventListener('visibilitychange', tick);
        tick();
      }
    };
  };
}

// Import this module with import() from the Train cards when they need live times.
export const subscribeLiveTrains = createLiveTrainsLoader(
  liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV), globalThis.document,
);
