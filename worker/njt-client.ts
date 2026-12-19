import bindings from 'gtfs-realtime-bindings';
import { BodyTooLarge, readCapped } from './bounded-body.ts';
// Used by the private Worker and its deployment-time static-feed builder. Fixed official host only.
export type NjtEndpoint = 'authenticateUser' | 'getToken' | 'getGTFS' | 'getVehiclePositions' | 'getTripUpdates' | 'getAlerts' | 'getBusDV';
export const RAW_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
const AUTH_RETRY_MINUTES = [0, 2, 5, 15, 30, 60] as const;
export const REFUSED_TOKEN_RETRY_MS = 60 * 60_000;
export function authRetryDelayMs(failures: number): number {
  return AUTH_RETRY_MINUTES[Math.min(failures, AUTH_RETRY_MINUTES.length - 1)]! * 60_000;
}
/** At most this many NJ Transit logins per rolling day, for each login (bus feeds, gates). */
export const AUTH_DAILY_LIMIT = 10, AUTH_DAY_MS = 86_400_000;
/** Login times still inside the rolling day; times from a clock that moved back are dropped. */
export function recentLogins(logins: readonly number[] | undefined, now: number): number[] {
  return (logins ?? []).filter(at => Number.isFinite(at) && at <= now && now - at < AUTH_DAY_MS);
}
/** One login rule for the bus feeds and the gates, so the two cannot drift (Neon, #486): the daily cap wins;
 *  then failed logins wait 2, 5, 15, 30, 60 minutes; after a refused token with no failed login, an hour. */
export function loginBlocked(now: number, authAt: number | undefined, failures: number, refusedToken: boolean, logins: readonly number[]): boolean {
  if (logins.length >= AUTH_DAILY_LIMIT) return true;
  const wait = failures ? authRetryDelayMs(failures) : refusedToken ? REFUSED_TOKEN_RETRY_MS : 0;
  return authAt !== undefined && now - authAt < wait;
}

export interface Credentials { NJT_API_USERNAME: string; NJT_API_PASSWORD: string }
export class NjtError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}
const SAFE_FAILURES = new Set(['configuration-missing', 'authentication-cooldown', 'request-ceiling', 'sql-write-budget', 'access-denied', 'rate-limited', 'http-error', 'empty-response', 'response-too-large', 'timed-out', 'network-error', 'invalid-token', 'invalid-response', 'redirect-refused']);
/** Never expose an exception message, upstream body or arbitrary error code in diagnostics. */
export function safeNjtFailure(error: unknown): string {
  return error instanceof NjtError && SAFE_FAILURES.has(error.code) ? error.code : 'unknown-error';
}

/** NJ Transit can send a JSON error with HTTP 200 instead of GTFS-Realtime protobuf. */
const ERROR_SCAN_BYTES = 64 * 1024;
const JSON_START = new Set([0x7b, 0x5b, 0x22, 0x6e, 0x74, 0x66, 0x2d, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39]);
/**
 * A feed starts with its header (field 1, byte 0x0a): decoding just that header is a cheap check for every reply. Its
 * version must be a version number such as "2.0", so whitespace before a JSON error is never read as a header (Codex
 * review of #454).
 */
function startsWithFeedHeader(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0x0a) return false;
  let length = 0, at = 1;
  for (let shift = 0; shift < 35; shift += 7, at++) {
    if (at >= bytes.byteLength) return false;
    length += (bytes[at]! & 0x7f) * 2 ** shift;
    if (bytes[at]! < 0x80) { at++; break; }
  }
  if (at + length > bytes.byteLength) return false;
  try { return /^\d+(\.\d+)*$/.test(bindings.transit_realtime.FeedHeader.decode(bytes.subarray(at, at + length)).gtfsRealtimeVersion); } catch { return false; }
}
/** NJ Transit's error text: the `errorMessage` field, or a reply that is one JSON string. Escapes are decoded. */
const ERROR_MESSAGE = /"errorMessage"\s*:\s*("(?:[^"\\]|\\.)*")/;
const LONE_STRING = /^\s*("(?:[^"\\]|\\.)*")\s*$/;
function njtErrorMessage(text: string): string {
  const literal = ERROR_MESSAGE.exec(text)?.[1] ?? LONE_STRING.exec(text)?.[1];
  try { return literal ? String(JSON.parse(literal)) : ''; } catch { return ''; }
}
function rejectGtfsRtJsonError(bytes: Uint8Array): void {
  // Empty bodies are counted by the archive as their own case; a reply that starts with a real feed header passes.
  if (!bytes.byteLength || startsWithFeedHeader(bytes)) return;
  // Only JSON-looking replies are checked further (after an optional UTF-8 BOM and JSON whitespace): an object, list,
  // string, number, true, false or null. Other replies pass through to the archive as before.
  let first = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (first < bytes.byteLength && (bytes[first] === 0x20 || bytes[first] === 0x09 || bytes[first] === 0x0a || bytes[first] === 0x0d)) first++;
  if (!JSON_START.has(bytes[first]!)) return;
  // Not a whole feed (cut-off ones included), so never saved as bus or train data. NJ Transit's known errors start with
  // their own words ("Invalid token.", "Daily usage limit:40000."), so only a message that starts that way gets its own
  // code, at any size and with no full JSON parse (Codex reviews of #454).
  const message = njtErrorMessage(new TextDecoder().decode(bytes.subarray(0, ERROR_SCAN_BYTES)));
  if (/^invalid token\b/i.test(message)) throw new NjtError('access-denied');
  if (/^daily usage limit\b/i.test(message)) throw new NjtError('rate-limited');
  throw new NjtError('invalid-response');
}

export async function njtRequest(endpoint: NjtEndpoint, fields: Record<string, string>, maxBytes: number, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000, api: 'bus' | 'bus-dv' | 'rail-gtfsrt' = 'bus'): Promise<Uint8Array<ArrayBuffer>> {
  if (endpoint === 'getBusDV') maxBytes = Math.min(maxBytes, 256 * 1024);
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    const base = api === 'rail-gtfsrt' ? 'https://raildata.njtransit.com/api/GTFSRT' : api === 'bus-dv' ? 'https://pcsdata.njtransit.com/api/BUSDV2' : 'https://pcsdata.njtransit.com/api/GTFSG2';
    const response = await fetchImpl(`${base}/${endpoint}`, {
      method: 'POST', body, redirect: 'manual', cache: 'no-store', signal: ctl.signal,
    });
    if (response.status >= 300 && response.status < 400) throw new NjtError('redirect-refused');
    if (!response.ok) throw new NjtError(response.status === 401 || response.status === 403 ? 'access-denied' : response.status === 429 ? 'rate-limited' : 'http-error');
    if (!response.body) throw new NjtError('empty-response');
    const bytes = await readCapped(response.body, maxBytes).catch(error => {
      if (error instanceof BodyTooLarge) throw new NjtError('response-too-large');
      throw error;
    });
    if (endpoint === 'getVehiclePositions' || endpoint === 'getTripUpdates' || endpoint === 'getAlerts') {
      rejectGtfsRtJsonError(bytes);
    }
    return bytes;
  } catch (error) {
    if (error instanceof NjtError) throw error;
    throw new NjtError(ctl.signal.aborted ? 'timed-out' : 'network-error');
  } finally { clearTimeout(timer); ctl.abort(); }
}
export async function authenticate(env: Credentials, fetchImpl: typeof fetch = fetch, api: 'bus' | 'bus-dv' = 'bus', timeoutMs = 15_000): Promise<string> {
  if (!env.NJT_API_USERNAME?.trim() || !env.NJT_API_PASSWORD?.trim()) throw new NjtError('configuration-missing');
  const bytes = await njtRequest('authenticateUser', { username: env.NJT_API_USERNAME, password: env.NJT_API_PASSWORD }, 16_384, fetchImpl, timeoutMs, api);
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value?.Authenticated !== true && String(value?.Authenticated).toLowerCase() !== 'true') throw new NjtError('access-denied');
    if (typeof value.UserToken !== 'string' || !value.UserToken.trim()) throw new NjtError('invalid-token');
    return value.UserToken;
  } catch (error) { throw error instanceof NjtError ? error : new NjtError('invalid-response'); }
}

export const authenticateBusDv = (env: Credentials, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000) => authenticate(env, fetchImpl, 'bus-dv', timeoutMs);
