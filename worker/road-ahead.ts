import { isDaleOrigin } from './origins';
import { ROAD_AHEAD_PATH, ROAD_SIDES, roadLines, stretchMeters, type RoadAheadAnswer, type RoadAnswer, type RoadLeg, type RoadSide } from '../src/domain/roadAhead';
import { readCapped } from './bounded-body';
import { tooManyRequests, type RateLimiter } from './read-limit';

/**
 * How bad the drive into the city is (D144): TomTom's seconds for every stretch of the local and the express roadway, now and usually.
 * TomTom's terms (11.4) allow no saved copy and none shared between people, so each look is asked for and passed straight on.
 * Two requests a look. TomTom's free 20,000 a month are shared with Dale Drive, and past them it only refuses; Dale stops itself far earlier.
 */
export { ROAD_AHEAD_PATH };
export const LOOKS_PER_DAY = 120;
const DEADLINE = 8000, MAX_BYTES = 256 * 1024;
const COUNT_KEY = 'road-looks', TAKE = 'https://routing-gate.internal/road-ahead/take', COUNT = 'https://routing-gate.internal/road-ahead/count';

export interface RoadAheadEnv {
  /** A secret. Without it this answers 503 and TomTom is never asked. */
  TOMTOM_KEY?: string;
  PUBLIC_READS?: RateLimiter;
  ROUTING_GATE?: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
}
type Clock = () => number;
const error = (status: number, code: string) => Response.json({ error: code }, { status });
const gate = (env: RoadAheadEnv) => env.ROUTING_GATE?.get(env.ROUTING_GATE.idFromName('tomtom'));

/** Every stretch's ends in the address and the way between them in the body, so TomTom keeps to this roadway and never picks a quicker one. */
const asked = Object.fromEntries(ROAD_SIDES.map(side => {
  const { points, breaks } = roadLines[side];
  return [side, {
    ends: breaks.map(i => points[i]!.join(',')).join(':'),
    body: JSON.stringify({ legs: breaks.slice(1).map((end, i) => ({ supportingPoints: points.slice(breaks[i]!, end + 1).map(([latitude, longitude]) => ({ latitude, longitude })) })) }),
    meters: stretchMeters(side),
  }];
})) as Record<RoadSide, { ends: string; body: string; meters: number[] }>;

type Summary = { lengthInMeters?: unknown; travelTimeInSeconds?: unknown; historicTrafficTravelTimeInSeconds?: unknown };
/** The stretches, or undefined when one is missing or not the length of our road: then TomTom read a place as another roadway, and the minutes are wrong. */
export function readLegs(side: RoadSide, data: unknown): RoadLeg[] | undefined {
  const legs = (data as { routes?: { legs?: { summary?: Summary }[] }[] } | null)?.routes?.[0]?.legs, { meters } = asked[side];
  if (!Array.isArray(legs) || legs.length !== meters.length) return;
  const read = legs.map(({ summary }): RoadLeg => [summary?.lengthInMeters, summary?.travelTimeInSeconds, summary?.historicTrafficTravelTimeInSeconds] as RoadLeg);
  if (read.every((leg, i) => leg.every(n => Number.isSafeInteger(n) && n > 0) && Math.abs(leg[0] - meters[i]!) <= Math.max(60, 0.2 * meters[i]!))) return read;
}

const isClosed = (data: { routes: { sections?: { simpleCategory?: unknown }[] }[] }) => !!data.routes[0]!.sections?.some(({ simpleCategory }) => simpleCategory === 'ROAD_CLOSURE');

async function askSide(side: RoadSide, key: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<RoadAnswer> {
  // An error's text can hold the address, and with it the key, so only fixed words are ever logged.
  try {
    const { ends, body } = asked[side];
    const answer = await fetchImpl(`https://api.tomtom.com/routing/1/calculateRoute/${ends}/json?traffic=true&computeTravelTimeFor=all&departAt=now&routeRepresentation=summaryOnly&sectionType=traffic&key=${encodeURIComponent(key)}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual', cache: 'no-store', signal });
    if (answer.status !== 200) {
      await answer.body?.cancel().catch(() => undefined);
      console.warn(`road_ahead_${side}_${answer.status}`);
      return null;
    }
    const data = JSON.parse(new TextDecoder().decode(await readCapped(answer.body!, MAX_BYTES))), legs = readLegs(side, data);
    if (!legs) { console.warn(`road_ahead_${side}_unreadable`); return null; }
    // On a road it is made to follow, TomTom gives a closed stretch its everyday seconds and only marks it closed (seen Dec 31, 2026).
    return isClosed(data) ? 'closed' : legs;
  } catch { console.warn(`road_ahead_${side}_failed`); return null; }
}

export async function roadAhead(request: Request, env: RoadAheadEnv, fetchImpl: typeof fetch = fetch, clock: Clock = Date.now): Promise<Response> {
  if (request.method !== 'GET') return error(405, 'road_ahead_method');
  if (!isDaleOrigin(request.headers.get('origin'))) return error(403, 'road_ahead_origin');
  if (await tooManyRequests(request, env.PUBLIC_READS, { name: 'road-ahead', delta: 30 })) return error(429, 'road_ahead_limit');
  const key = env.TOMTOM_KEY?.trim(), counter = gate(env);
  if (!key || !counter) return error(503, 'road_ahead_off');
  // One clock for the whole look, the counter included. A look counted too late stays counted.
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE)]);
  try {
    signal.throwIfAborted();
    const taken = await Promise.race([new Promise<never>((_, late) => signal.addEventListener('abort', () => late(signal.reason), { once: true })), counter.fetch(new Request(TAKE, { method: 'POST' }))]);
    if (!taken.ok) return error(taken.status, taken.status === 429 ? 'road_ahead_day' : 'road_ahead_unavailable');
  } catch { return error(503, 'road_ahead_unavailable'); }
  const [local, express] = await Promise.all([askSide('local', key, fetchImpl, signal), askSide('express', key, fetchImpl, signal)]);
  if (!local && !express) return error(502, 'road_ahead_unavailable');
  return Response.json({ v: 1, at: clock(), local: local ?? null, express: express ?? null } satisfies RoadAheadAnswer);
}

/** Looks used since midnight UTC, for the twice-daily check. */
export async function roadAheadHealth(env: RoadAheadEnv): Promise<{ day: number } | { unavailable: true }> {
  try {
    const answer = await gate(env)!.fetch(new Request(COUNT, { signal: AbortSignal.timeout(2000) })), { day } = await answer.json() as { day?: unknown };
    if (answer.ok && Number.isSafeInteger(day)) return { day: day as number };
  } catch { /* Said below. */ }
  return { unavailable: true };
}

type LookStorage = { get(key: string): Promise<unknown>; put(key: string, value: { day: string; count: number }): Promise<void>; sync(): Promise<void> };
/** Counts the looks inside a Durable Object, one at a time, each saved before TomTom is asked and never taken back. */
export class RoadAheadGate {
  private line: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: LookStorage, private readonly clock: Clock = Date.now) {}
  static owns(request: Request) { return new URL(request.url).pathname.startsWith('/road-ahead/'); }

  fetch(request: Request): Promise<Response> {
    const turn = this.line.then(async () => {
      try {
        const day = new Date(this.clock()).toISOString().slice(0, 10), saved = await this.storage.get(COUNT_KEY) as { day?: unknown; count?: unknown } | undefined;
        if (saved !== undefined && (typeof saved?.day !== 'string' || !Number.isSafeInteger(saved.count))) throw new Error('count unreadable');
        const count = saved?.day === day ? saved.count as number : 0;
        if (request.url === COUNT) return Response.json({ day: count });
        if (request.url !== TAKE) return error(404, 'road_ahead_unknown');
        if (count >= LOOKS_PER_DAY) { console.warn('road_ahead_day'); return error(429, 'road_ahead_day'); }
        await this.storage.put(COUNT_KEY, { day, count: count + 1 });
        await this.storage.sync();
        return Response.json({ day: count + 1 });
      } catch { console.warn('road_ahead_count_failed'); return error(503, 'road_ahead_unavailable'); }
    });
    this.line = turn;
    return turn;
  }
}
