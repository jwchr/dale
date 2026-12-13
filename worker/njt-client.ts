import bindings from 'gtfs-realtime-bindings';
import { BodyTooLarge, readCapped } from './bounded-body.ts';
// Used by the private Worker and its deployment-time static-feed builder. Fixed official host only.
export type NjtEndpoint = 'authenticateUser' | 'getToken' | 'getGTFS' | 'getVehiclePositions' | 'getTripUpdates' | 'getAlerts' | 'getBusDV';
export const RAW_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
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
const JSON_PARSE_MAX_BYTES = 64 * 1024;
function rejectGtfsRtJsonError(bytes: Uint8Array): void {
  // A feed's first byte is 0x0a (its header field), which is also a JSON newline, so a reply is "JSON-looking" when
  // '{' or '[' follows an optional UTF-8 BOM and any JSON whitespace. Only those replies are checked, so a normal feed
  // costs one short scan (Codex, CodeRabbit and Neon reviews of #454).
  let first = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (first < bytes.byteLength && (bytes[first] === 0x20 || bytes[first] === 0x09 || bytes[first] === 0x0a || bytes[first] === 0x0d)) first++;
  if (bytes[first] !== 0x7b && bytes[first] !== 0x5b) return;
  // Small replies are read as JSON so a known NJ Transit error gets its own code. Larger ones skip the parse.
  if (bytes.byteLength <= JSON_PARSE_MAX_BYTES) {
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* Not JSON: the feed check below decides. */ }
    const message = parsed && typeof parsed === 'object' ? (parsed as { errorMessage?: unknown }).errorMessage : undefined;
    if (typeof message === 'string') {
      if (/invalid token/i.test(message)) throw new NjtError('access-denied');
      if (/daily usage limit/i.test(message)) throw new NjtError('rate-limited');
    }
    if (parsed !== null && typeof parsed === 'object') throw new NjtError('invalid-response');
  }
  // Keep a JSON-looking reply only if it really is a GTFS-Realtime feed (a header length of 123 or 91 bytes starts
  // like this); anything else, cut-off JSON included, is never saved as bus or train data (Codex review of #454).
  try { bindings.transit_realtime.FeedMessage.decode(bytes); } catch { throw new NjtError('invalid-response'); }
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
