import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { clockSample, liveNow, noteServerClock } from './appClock';

const POLL_MS = 30_000;
const TIMEOUT_MS = 8_000;
const now = () => liveNow(Date.now());

export type LiveRailPage = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;

interface LiveRailSource<Packet, Snapshot> {
  path: string;
  maxBytes: number;
  parse(value: unknown): Packet | undefined;
  /** When the packet expires; undefined when it is not live or already too old. */
  freshUntil(packet: Packet, at: number): number | undefined;
  madeAt(packet: Packet): number | null;
  unavailable(packet: Packet): Packet;
  snapshot(packet: Packet | undefined, now: () => number): Snapshot;
}

export function createLiveRailLoader<Packet extends { state: 'live' | 'unavailable' }, Snapshot>(
  { path, maxBytes, parse, freshUntil, madeAt, unavailable, snapshot }: LiveRailSource<Packet, Snapshot>,
  api: string | undefined, page?: LiveRailPage, request = fetch,
) {
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let packet: Packet | undefined;
  let current = snapshot(undefined, now), lastStart = -Infinity;
  let active: AbortController | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  const listening = () => !!api && listeners.size > 0 && !page?.hidden;

  function publish(answer?: Packet) {
    packet = answer;
    current = snapshot(answer, now);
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
      const expires = freshUntil(packet, at);
      if (expires === undefined) publish(unavailable(packet));
      else untilExpiry = expires - at + 1;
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
    let answer: Packet | undefined;
    try {
      const sentAt = clockSample();
      const response = await request(new URL(path, api), { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal });
      if (response.ok && !controller.signal.aborted) {
        noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt);
        const text = await response.text();
        if (text.length <= maxBytes) answer = parse(JSON.parse(text));
      }
    } catch { /* Keep the previous answer until it expires. */ }
    finally {
      clearTimeout(timeout);
      active = undefined;
      if (answer && !controller.signal.aborted && listening()) {
        // A server that just restarted can answer from an older saved copy, so times never step back.
        const older = answer.state === 'live' && packet?.state === 'live' && (madeAt(answer) ?? 0) < (madeAt(packet) ?? 0);
        if (answer.state === 'unavailable' || (!older && freshUntil(answer, now()) !== undefined)) publish(answer);
      }
      tick();
    }
  }

  return (listener: (snapshot: Snapshot) => void): (() => void) => {
    const subscription = (value: Snapshot) => listener(value);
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
