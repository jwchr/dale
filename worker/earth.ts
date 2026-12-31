import { allowedOrigin, isDaleOrigin } from './origins';
import { readCapped } from './bounded-body';
import type { ChargersEnv } from './chargers';
import { tooManyRequests } from './read-limit';

/**
 * Google's photorealistic 3D tiles for the live map up close (D138, docs/plans/2026-12-29-google-earth-map.md).
 * Google wants the key on every request, so every tile passes through here and the key never leaves this file.
 * Only the root request is billed: 1,000 a month are free, and this Worker counts each one before it is sent and never makes the next.
 */
export const EARTH_ROOT = '/v1/earth/root';
export const EARTH_TILES = '/v1/earth/tile/';
const GOOGLE = 'https://tile.googleapis.com/';
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** The longest month, and a minute for a request saved in one month that reaches Google in the next. */
const MONTH = 31 * DAY + MINUTE;
export const ROOTS_PER_MONTH = 1000;
export const ROOTS_PER_DAY = 32;
/** Under Google's 12,000 a minute for the whole project. A guess until the trial measures it. Counted in memory by each running copy of the
 *  Worker, so it is approximate: tiles cost nothing, and past Google's own limit they only fail for the rest of that minute. */
export const TILES_PER_MINUTE = 3000;
/** As long as one root request is good for, so a scene never asks twice. It opens tiles only. */
export const PASS_LASTS = 3 * HOUR;
const DEADLINE = 10_000;
/** The longest a root request may wait for its count to be saved. */
const SAVE_WITHIN = 5_000;
const ROOT_BYTES = 1024 * 1024, JSON_BYTES = 8 * 1024 * 1024;
const COUNT_KEY = 'earth-roots';
const ROOT_CALL = 'https://routing-gate.internal/earth/root', COUNT_CALL = 'https://routing-gate.internal/earth/count';

export interface EarthEnv extends ChargersEnv {
  /** A secret only the owner sets. Without it nothing here answers. */
  GOOGLE_TILES_KEY?: string;
  ROUTING_GATE?: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
}
type EarthStorage = { get(key: string): Promise<unknown>; put(key: string, value: number[]): Promise<void>; sync(): Promise<void> };
type Clock = () => number;

const error = (status: number, code: string, headers?: HeadersInit) => Response.json({ error: code }, { status, headers });
const encoder = new TextEncoder();
const base64url = (bytes: ArrayBuffer) => Buffer.from(bytes).toString('base64url');
const googleKey = (env: EarthEnv) => env.GOOGLE_TILES_KEY?.trim() || undefined;
const gate = (env: EarthEnv) => env.ROUTING_GATE?.get(env.ROUTING_GATE.idFromName('earth'));
/** An error's text can hold the address, and with it the key, so only the code is ever logged. */
const failed = (code: string) => { console.warn(code); return error(502, code); };

const signer = (key: string) => crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const signed = (person: string, until: number) => encoder.encode(`dale-earth-pass.${person}.${until}`);
/** Proof for the tiles that this phone was signed in when the scene opened, so the sign-in key itself is never in an address. */
async function makePass(key: string, person: string, until: number): Promise<string> {
  return `${person}.${until}.${base64url(await crypto.subtle.sign('HMAC', await signer(key), signed(person, until)))}`;
}
/** Who holds this pass, or undefined for one that is wrong or over. */
async function passHolder(key: string, pass: string, now: number): Promise<string | undefined> {
  const [, person, until, proof] = /^([\w-]{43})\.(\d{13})\.([\w-]{43})$/.exec(pass) ?? [];
  if (!person || !until || !proof || Number(until) <= now) return undefined;
  return await crypto.subtle.verify('HMAC', await signer(key), Buffer.from(proof, 'base64url'), signed(person, Number(until))) ? person : undefined;
}

/** Dale Drive's Worker keeps the sign-ins (D137) and says with every answer whether the key is a good one. The place is Times Square: nobody's own. */
async function signedIn(env: EarthEnv, key: string): Promise<boolean> {
  if (!env.CHARGERS) throw new Error('no sign-ins');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const said = await Promise.race([env.CHARGERS.nearby({ lat: 40.758, lon: -73.986, miles: 0.1, leaveOutNyc: true, order: 'nearest', key }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('late')), DEADLINE); })]) as { signedIn?: unknown } | null;
    if (!said) throw new Error('no answer');
    return said.signedIn === true;
  } finally { clearTimeout(timer); }
}

/** Opens a scene: `{ key }` from the Google sign-in in, the root of Google's tiles and a pass for the rest of them out. */
export async function earthRoot(request: Request, env: EarthEnv, clock: Clock = Date.now): Promise<Response> {
  if (request.method !== 'POST') return error(405, 'earth_method');
  if (!isDaleOrigin(request.headers.get('origin'))) return error(403, 'earth_origin');
  if (await tooManyRequests(request, env.PUBLIC_READS, { name: 'earth', delta: 30 })) return error(429, 'earth_limit');
  const google = googleKey(env), counter = gate(env);
  if (!google || !counter) return error(503, 'earth_off');
  let key: unknown;
  try {
    const signal = AbortSignal.timeout(DEADLINE), late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('late')), { once: true }));
    late.catch(() => undefined);
    key = request.body && (JSON.parse(new TextDecoder().decode(await readCapped(request.body, 512, chunk => Promise.race([chunk(), late])))) as { key?: unknown } | null)?.key;
  } catch { /* Too long, too slow or not JSON: no key. */ }
  if (typeof key !== 'string' || !/^[\w-]{20,100}$/.test(key)) return error(401, 'earth_sign_in');
  try { if (!await signedIn(env, key)) return error(401, 'earth_sign_in'); }
  catch { console.warn('earth_sign_in_unknown'); return error(503, 'earth_unavailable'); }
  try {
    const person = base64url(await crypto.subtle.digest('SHA-256', encoder.encode(key)));
    const answer = await counter.fetch(new Request(ROOT_CALL, { method: 'POST', body: person }));
    if (!answer.ok) return new Response(answer.body, { status: answer.status });
    const until = clock() + PASS_LASTS;
    return Response.json({ until, pass: await makePass(google, person, until), root: await answer.json() });
  } catch { return failed('earth_failed'); }
}

/** One tile or tile list, exactly as Google names it. Letters that need escaping, dots in a folder and Google's billed root address fit no part of this. */
const TILE = /^v1\/3dtiles\/datasets\/[\w=-]+\/files\/[\w=-]+\.(json|glb)$/;
export function createEarthTiles(fetchImpl: typeof fetch = fetch, clock: Clock = Date.now) {
  let minute = 0;
  const asked = new Map<string, number>();
  return async (request: Request, env: EarthEnv): Promise<Response> => {
    const headers = new Headers({ 'access-control-allow-origin': allowedOrigin(request.headers.get('origin')), vary: 'Origin', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    const refuse = (status: number, code: string) => error(status, code, headers);
    if (request.method !== 'GET') return refuse(405, 'earth_method');
    if (!isDaleOrigin(request.headers.get('origin'))) return refuse(403, 'earth_origin');
    const google = googleKey(env), url = new URL(request.url), path = url.pathname.slice(EARTH_TILES.length), kind = TILE.exec(path)?.[1];
    if (!google) return refuse(503, 'earth_off');
    const session = url.searchParams.get('session') ?? '', names = [...url.searchParams.keys()].sort().join();
    if (!kind || names !== 'pass,session' || !/^[\w=-]{1,300}$/.test(session)) return refuse(400, 'earth_tile');
    const now = clock(), person = await passHolder(google, url.searchParams.get('pass')!, now);
    if (!person) return refuse(401, 'earth_pass');
    if (minute !== Math.floor(now / MINUTE)) { minute = Math.floor(now / MINUTE); asked.clear(); }
    const count = (asked.get(person) ?? 0) + 1;
    asked.set(person, count);
    if (count > TILES_PER_MINUTE) { headers.set('retry-after', '60'); return refuse(429, 'earth_limit'); }
    try {
      const known = request.headers.get('if-none-match');
      // no-store: Google's terms forbid keeping its tiles here. Only the phone's own browser may, by Google's rules passed on below.
      const answer = await fetchImpl(`${GOOGLE}${path}?session=${encodeURIComponent(session)}&key=${encodeURIComponent(google)}`,
        { redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE)]), ...(known && { headers: { 'if-none-match': known } }) });
      if (answer.status !== 200 && answer.status !== 304) {
        await answer.body?.cancel().catch(() => undefined); // Google's own words could repeat the key.
        console.warn(`earth_tile_${answer.status}`);
        return refuse(answer.status >= 400 && answer.status < 500 ? answer.status : 502, 'earth_google');
      }
      for (const name of ['cache-control', 'etag', 'expires']) { const value = answer.headers.get(name); if (value) headers.set(name, value); }
      if (answer.status === 304) return new Response(null, { status: 304, headers });
      headers.set('content-type', kind === 'json' ? 'application/json' : 'model/gltf-binary');
      if (kind === 'glb') return new Response(answer.body, { headers });
      const list = new TextDecoder().decode(await readCapped(answer.body!, JSON_BYTES));
      if (list.includes(google)) throw new Error('key');
      return new Response(list, { headers });
    } catch {
      headers.set('cache-control', 'no-store');
      for (const name of ['etag', 'expires', 'content-type']) headers.delete(name);
      console.warn('earth_tile_failed');
      return refuse(502, 'earth_google');
    }
  };
}

/** How many of the free openings are used, for the twice-daily check. Totals only. */
export async function earthHealth(env: EarthEnv): Promise<{ month: number; day: number } | { unavailable: true }> {
  try {
    const answer = await gate(env)!.fetch(new Request(COUNT_CALL, { signal: AbortSignal.timeout(2000) }));
    const { month, day } = await answer.json() as { month?: unknown; day?: unknown };
    if (answer.ok && Number.isSafeInteger(month) && Number.isSafeInteger(day)) return { month: month as number, day: day as number };
  } catch { /* Said below. */ }
  return { unavailable: true };
}

/** The one place that asks Google for a root, inside a Durable Object so that every request is counted in one line. */
export class EarthGate {
  private readonly opening = new Set<string>();
  private line: Promise<unknown> = Promise.resolve();
  constructor(private readonly storage: EarthStorage, private readonly env: EarthEnv, private readonly fetchImpl: typeof fetch = fetch, private readonly clock: Clock = Date.now) {}

  static owns(request: Request) { return new URL(request.url).pathname.startsWith('/earth/'); }

  async fetch(request: Request): Promise<Response> {
    if (request.url === COUNT_CALL) {
      try { const { month, day } = await this.sent(); return Response.json({ month: month.length, day: day.length }); }
      catch { return error(503, 'earth_unavailable'); }
    }
    const google = googleKey(this.env);
    if (request.url !== ROOT_CALL || !google) return error(503, 'earth_off');
    const person = await request.text();
    if (this.opening.has(person)) return error(429, 'earth_busy');
    this.opening.add(person);
    try {
      const refused = await this.reserve();
      if (refused) return refused;
      const { fetchImpl } = this; // Called on its own: Cloudflare's fetch refuses this.fetchImpl(…).
      const answer = await fetchImpl(`${GOOGLE}v1/3dtiles/root.json?key=${encodeURIComponent(google)}`, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(DEADLINE) });
      if (answer.status !== 200) {
        await answer.body?.cancel().catch(() => undefined);
        return failed(`earth_root_${answer.status}`);
      }
      const text = new TextDecoder().decode(await readCapped(answer.body!, ROOT_BYTES));
      if (text.includes(google) || !(JSON.parse(text) as { root?: unknown } | null)?.root) return failed('earth_root_invalid');
      return new Response(text, { headers: { 'content-type': 'application/json' } });
    } catch { return failed('earth_root_failed'); }
    finally { this.opening.delete(person); }
  }

  /** Saved before it is sent, one at a time, and never taken back: a request that failed may still have been billed. */
  private reserve(): Promise<Response | undefined> {
    const turn = this.line.then(async () => {
      try {
        const { month, day } = await this.sent();
        if (month.length >= ROOTS_PER_MONTH || day.length >= ROOTS_PER_DAY) return error(429, month.length >= ROOTS_PER_MONTH ? 'earth_month' : 'earth_day');
        // The latest moment it may still go out is what is saved, so it never leaves the count sooner than its 31 days after Google saw it.
        const latest = this.clock() + SAVE_WITHIN;
        await this.storage.put(COUNT_KEY, [...month, latest]);
        await this.storage.sync();
        if (this.clock() <= latest) return undefined;
        console.warn('earth_count_slow');
        return error(503, 'earth_unavailable');
      } catch { console.warn('earth_count_failed'); return error(503, 'earth_unavailable'); }
    });
    this.line = turn;
    return turn;
  }

  private async sent() {
    const saved = await this.storage.get(COUNT_KEY) ?? [], now = this.clock();
    if (!Array.isArray(saved) || !saved.every(Number.isSafeInteger)) throw new Error('count unreadable');
    const month = (saved as number[]).filter(at => at > now - MONTH);
    return { month, day: month.filter(at => at > now - DAY) };
  }
}
