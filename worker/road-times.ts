import { isDaleOrigin } from './origins';
import pkg from '../package.json' with { type: 'json' };
import { ROAD_BATCH_SIZE, ROAD_WORKER_DEADLINE, WALK_METERS, type Coordinates, type RoadAnswer, type RoadStop, type RoadTime } from '../src/domain/nyNow';
import { inServedArea } from '../src/domain/chargers';
import { EarthGate, type EarthEnv } from './earth';
import { RoadAheadGate } from './road-ahead';

export const ROAD_PATH = '/v1/road-times';
const DALE_URL = 'https://jwchr.github.io/dale/';
/** The free routing service in use (D93). It lives in code: as a server setting it was missed at release, and every search failed from Dec 22 to 26. */
export const ROUTING_BASE = 'https://routing.openstreetmap.de/';
const MAX_BYTES = 8192;
const SPACING = 1100;
const DEADLINE = ROAD_WORKER_DEADLINE;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Whole-Worker caps on FOSSGIS calls. The gate keeps its call times (timestamps only, no rider data) in its
// own Durable Object storage so a restart does not reset them. A household search makes at most 4.
export const UPSTREAM_PER_HOUR = 240;
export const UPSTREAM_PER_DAY = 1000;

/** `walk: false` asks for drives only: no second FOSSGIS call, which it holds for about 8 s. */
type Trip = { origin: Coordinates; stops: RoadStop[]; walk?: false };
const CALLS_KEY = 'upstream-calls';
export type RoadRefusal = { reason: 'hourly-cap' | 'daily-cap'; at: number };
type CallState = (number | RoadRefusal)[];
export type GateStorage = { get(key: string): Promise<unknown>; put(key: string, value: CallState): Promise<void>; sync(): Promise<void> };
type RoutingSettings = { ROUTING_BASE_URL?: string; ROUTING_CONTACT?: string };
export interface RoutingEnv extends RoutingSettings {
  ROUTING_GATE?: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
}

export async function roadTimesHealth(env: RoutingEnv): Promise<{ lastRefusal: RoadRefusal | null; unavailable?: true }> {
  if (!env.ROUTING_GATE) return { lastRefusal: null };
  try {
    const response = await env.ROUTING_GATE.get(env.ROUTING_GATE.idFromName('fossgis'))
      .fetch(new Request('https://routing-gate.internal/health', { signal: AbortSignal.timeout(2000) }));
    if (!response.ok) return { lastRefusal: null, unavailable: true };
    const { lastRefusal } = await response.json() as { lastRefusal?: RoadRefusal };
    return { lastRefusal: lastRefusal && Number.isSafeInteger(lastRefusal.at)
      && (lastRefusal.reason === 'hourly-cap' || lastRefusal.reason === 'daily-cap')
      ? { reason: lastRefusal.reason, at: lastRefusal.at } : null };
  } catch { return { lastRefusal: null, unavailable: true }; } // Never blocks the collection answer, and never reads as fine.
}

const error = (status: number, code = 'routing_unavailable') => Response.json({ error: code }, { status });
const coordinate = (value: unknown): value is Coordinates => {
  if (!value || typeof value !== 'object') return false;
  const { lat, lon } = value as Coordinates;
  return inServedArea(lat, lon);
};

async function readTrip(request: Request, signal: AbortSignal): Promise<Trip | Response> {
  if (Number(request.headers.get('content-length')) > MAX_BYTES) return error(413, 'routing_size');
  if (!request.body) return error(400, 'routing_invalid');
  const reader = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }).getReader();
  const bytes = new Uint8Array(MAX_BYTES);
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (offset + chunk.value.byteLength > MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return error(413, 'routing_size');
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset))) as Trip;
    if (!coordinate(data?.origin) || !Array.isArray(data.stops) || data.stops.length < 1 || data.stops.length > ROAD_BATCH_SIZE) return error(400, 'routing_invalid');
    const seen = new Set<string>();
    const stops: RoadStop[] = [];
    for (const stop of data.stops) {
      if (typeof stop?.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(stop.id) || seen.has(stop.id) || !coordinate(stop)) return error(400, 'routing_invalid');
      const { id, lat, lon } = stop;
      seen.add(id);
      stops.push({ id, lat, lon });
    }
    return { origin: { lat: data.origin.lat, lon: data.origin.lon }, stops, ...(data.walk === false && { walk: false }) };
  } catch {
    return error(400, 'routing_invalid');
  } finally {
    reader.releaseLock();
  }
}

/** The Worker validates and limits requests, and forwards only the checked coordinates to the gate. */
export function createRoadTimesHandler(clock = Date.now) {
  const attempts = new Map<string, number[]>();
  return async (request: Request, env: RoutingEnv) => {
    if (request.method !== 'POST') return error(405, 'routing_method');
    if (!isDaleOrigin(request.headers.get('origin'))) return error(403, 'routing_origin');
    const now = clock(), deadline = now + DEADLINE;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE)]);
    const ip = request.headers.get('cf-connecting-ip') ?? '';
    // Entries are ordered by last attempted request. Expire old addresses without scanning active ones.
    for (const [key, times] of attempts) {
      if (times[times.length - 1]! > now - MINUTE) break;
      attempts.delete(key);
    }
    const recent = (attempts.get(ip) ?? []).filter(time => time > now - MINUTE);
    if (recent.length >= 6) return error(429, 'routing_limit');
    attempts.delete(ip);
    attempts.set(ip, [...recent, now]);

    try {
      // Bound both the bytes and time spent reading an arbitrarily slow client body.
      const body = await readTrip(request, signal);
      if (signal.aborted || clock() >= deadline) return error(request.signal.aborted ? 499 : 504);
      if (body instanceof Response) return body;
      if (!env.ROUTING_GATE) return error(503);
      const response = await env.ROUTING_GATE.get(env.ROUTING_GATE.idFromName('fossgis')).fetch(new Request('https://routing-gate.internal/', {
        method: 'POST', body: JSON.stringify({ ...body, deadline }), signal,
      }));
      if (signal.aborted || clock() >= deadline) return error(request.signal.aborted ? 499 : 504);
      return response;
    } catch {
      if (signal.aborted || clock() >= deadline) return error(request.signal.aborted ? 499 : 504);
      console.warn('road_times_gate_failed');
      return error(503);
    }
  };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

class UpstreamError extends Error {
  constructor(readonly code: string) { super(code); }
}

type Row = (number | null)[];
function tableRow(value: unknown, count: number): Row {
  if (Array.isArray(value) && value.length === 1 && Array.isArray(value[0]) && value[0].length === count
    && value[0].every((n: unknown) => n === null || (typeof n === 'number' && Number.isFinite(n) && n >= 0))) return value[0];
  throw new UpstreamError('road_times_upstream_bad_answer');
}

// Storage holds only the FOSSGIS call times for the caps. A caller holds the gate until both of its upstream calls have settled.
export class RoutingGate {
  private running = false;
  private waiting?: () => void;
  private lastCallStart?: number;
  private lastCallEnd = 0;
  private calls: number[] = [];
  private lastRefusal?: RoadRefusal;
  private loadPending?: Promise<void>;
  private earth?: EarthGate;
  private ahead?: RoadAheadGate;

  private load() {
    return this.loadPending ??= this.state.storage.get(CALLS_KEY).then(saved => {
      // Keep the call-time array: older Workers filter out the optional non-numeric last entry on rollback.
      if (!Array.isArray(saved)) return;
      this.calls = saved.filter((n): n is number => Number.isFinite(n));
      const refusal = saved.at(-1) as Partial<RoadRefusal> | undefined;
      if (refusal && typeof refusal.at === 'number' && Number.isSafeInteger(refusal.at) && (refusal.reason === 'hourly-cap' || refusal.reason === 'daily-cap'))
        this.lastRefusal = { reason: refusal.reason, at: refusal.at };
    }).catch(error => { this.loadPending = undefined; throw error; });
  }

  constructor(private readonly state: { storage: GateStorage }, private readonly env: RoutingSettings & EarthEnv, private readonly fetchImpl: typeof fetch = fetch, private readonly clock = Date.now) {}

  async fetch(request: Request): Promise<Response> {
    // Another object of this class, with its own storage, counts what Dale asks Google for (worker/earth.ts).
    if (EarthGate.owns(request)) return (this.earth ??= new EarthGate(this.state.storage, this.env, this.fetchImpl, this.clock)).fetch(request);
    // And a third counts the looks at TomTom's traffic (worker/road-ahead.ts).
    if (RoadAheadGate.owns(request)) return (this.ahead ??= new RoadAheadGate(this.state.storage as unknown as ConstructorParameters<typeof RoadAheadGate>[0], this.clock)).fetch(request);
    if (request.method === 'GET' && new URL(request.url).pathname === '/health') {
      try { await this.load(); } catch { return error(503); }
      return Response.json({ lastRefusal: this.lastRefusal ?? null });
    }
    // Private binding. The public Worker constructs this body from an allowlist.
    const { origin, stops, walk, deadline } = await request.json() as Trip & { deadline: number };
    const remaining = deadline - this.clock();
    if (remaining <= 0) return error(504);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(remaining)]);
    const stopped = () => error(request.signal.aborted ? 499 : 504);
    if (signal.aborted) return stopped();
    if (this.running) {
      if (this.waiting) return error(429, 'routing_busy');
      const admitted = await new Promise<boolean>(resolve => {
        const abort = () => { this.waiting = undefined; resolve(false); };
        this.waiting = () => { signal.removeEventListener('abort', abort); resolve(true); };
        signal.addEventListener('abort', abort, { once: true });
      });
      if (!admitted) return stopped();
    }
    this.running = true;
    try {
      if (signal.aborted || this.clock() >= deadline) return stopped();
      // Fail closed before any upstream call when a search could pass either cap.
      // Read the saved call times before any upstream call; fail closed if storage cannot be read.
      try { await this.load(); } catch {
        console.warn('road_times_cap_store');
        return error(503);
      }
      const at = this.clock();
      this.calls = this.calls.filter(time => time > at - 24 * HOUR);
      const lastHour = this.calls.filter(time => time > at - HOUR).length;
      const most = walk === false ? 1 : 2;
      if (lastHour + most > UPSTREAM_PER_HOUR || this.calls.length + most > UPSTREAM_PER_DAY) {
        this.lastRefusal = { reason: this.calls.length + most > UPSTREAM_PER_DAY ? 'daily-cap' : 'hourly-cap', at };
        // No work goes upstream on a refusal, so save the event in the existing cap checkpoint here.
        try { await this.state.storage.put(CALLS_KEY, [...this.calls, this.lastRefusal]); }
        catch { console.warn('road_times_cap_store'); }
        console.warn('road_times_cap');
        return error(429, 'routing_limit');
      }
      const car = await this.table('car', origin, stops, deadline, signal);
      const answer: RoadTime[] = [];
      const walkStops: RoadStop[] = [], walking: RoadTime[] = [];
      stops.forEach((stop, i) => {
        const driveMeters = car.distances![i]!, driveSeconds = car.durations[i]!;
        if (driveMeters === null || driveSeconds === null) return;
        const time: RoadTime = { id: stop.id, driveMeters, driveMin: Math.ceil(driveSeconds / 60),
          driveMiles: Math.round(driveMeters / 1609.344 * 10) / 10, walkMin: null };
        answer.push(time);
        if (walk !== false && driveMeters <= WALK_METERS) { walkStops.push(stop); walking.push(time); }
      });
      if (walkStops.length) {
        try {
          const foot = await this.table('foot', origin, walkStops, deadline, signal);
          walking.forEach((time, i) => {
            const seconds = foot.durations[i]!;
            if (seconds !== null) time.walkMin = Math.ceil(seconds / 60);
          });
        } catch (cause) {
          // A cap-storage failure is not a foot-route failure: the whole answer becomes 503.
          if (signal.aborted || this.clock() >= deadline || !(cause instanceof UpstreamError) || cause.code === 'road_times_cap_store') throw cause;
          console.warn(cause.code);
        }
      }
      if (signal.aborted || this.clock() >= deadline) return stopped();
      return Response.json({ askedAt: this.clock(), source: 'FOSSGIS OSRM', stops: answer } satisfies RoadAnswer);
    } catch (cause) {
      if (signal.aborted || this.clock() >= deadline || (cause instanceof DOMException && cause.name === 'TimeoutError')) {
        if (!request.signal.aborted) console.warn('road_times_deadline');
        return stopped();
      }
      console.warn(cause instanceof UpstreamError ? cause.code : 'road_times_upstream_failed');
      return error(503);
    } finally {
      const next = this.waiting;
      this.waiting = undefined;
      this.running = Boolean(next);
      next?.();
    }
  }

  private async table(mode: 'car' | 'foot', origin: Coordinates, stops: RoadStop[], deadline: number, signal: AbortSignal) {
    try {
      const base = new URL(this.env.ROUTING_BASE_URL?.trim() || ROUTING_BASE);
      if (base.protocol !== 'https:' || base.username || base.password) throw new UpstreamError('road_times_base_unavailable');
      const coords = [origin, ...stops].map(({ lat, lon }) => `${lon},${lat}`).join(';');
      const url = new URL(`routed-${mode}/table/v1/driving/${coords}`, base.href.replace(/\/?$/, '/'));
      const destinations = stops.map((_, i) => i + 1).join(';');
      url.search = `sources=0&destinations=${destinations}&annotations=${mode === 'car' ? 'duration,distance' : 'duration'}`;
      const contact = this.env.ROUTING_CONTACT?.trim();
      const headers = { 'user-agent': `Dale/${(pkg as { version: string }).version} (+${DALE_URL}${contact ? `; ${contact}` : ''})`, referer: DALE_URL };
      const now = this.clock();
      const start = Math.max((this.lastCallStart ?? now) + SPACING, this.lastCallEnd);
      if (start >= deadline) throw new DOMException('Routing deadline', 'TimeoutError');
      if (start > now) await wait(start - now, signal);
      signal.throwIfAborted();
      if (this.clock() >= deadline) throw new DOMException('Routing deadline', 'TimeoutError');
      // Save the call before making it, so a restart right after still counts it.
      // Memory changes only after the save works, so a failed save leaves no call that never happened.
      // The saved time is the deadline, the latest the call can start, so the rolling hour never drops it early.
      // sync() waits for the flush: Cloudflare holds outgoing requests until then, so the start below is the real one.
      const nextCalls = [...this.calls, deadline];
      try {
        await this.state.storage.put(CALLS_KEY, this.lastRefusal ? [...nextCalls, this.lastRefusal] : nextCalls);
        await this.state.storage.sync();
      } catch { throw new UpstreamError('road_times_cap_store'); }
      this.calls = nextCalls;
      signal.throwIfAborted();
      if (this.clock() >= deadline) throw new DOMException('Routing deadline', 'TimeoutError');
      // Space the next call from the real start, after the save, so a slow save never shortens the 1.1 s gap.
      this.lastCallStart = this.clock();
      try {
        // Called on its own, never as this.fetchImpl(…): Cloudflare's fetch refuses that with "Illegal invocation".
        const { fetchImpl } = this;
        const response = await fetchImpl(url, { headers, signal, redirect: 'manual', cache: 'no-store' });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new UpstreamError(`road_times_upstream_${response.status}`);
        }
        const result = await response.json() as { code?: string; durations?: unknown; distances?: unknown };
        if (result?.code !== 'Ok') throw new UpstreamError('road_times_upstream_bad_answer');
        return { durations: tableRow(result.durations, stops.length), distances: mode === 'car' ? tableRow(result.distances, stops.length) : undefined };
      } finally {
        this.lastCallEnd = this.clock();
      }
    } catch (cause) {
      if (cause instanceof UpstreamError || (cause instanceof DOMException && cause.name === 'TimeoutError') || signal.aborted) throw cause;
      throw new UpstreamError('road_times_upstream_failed');
    }
  }
}
