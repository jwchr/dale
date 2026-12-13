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

/** NJ Transit can send a small JSON error with HTTP 200 instead of GTFS-Realtime protobuf. */
const JSON_ERROR_MAX_BYTES = 1024 * 1024, JSON_LEAD_SCAN_BYTES = 1024;
function rejectGtfsRtJsonError(bytes: Uint8Array, rejectOtherJson: boolean): void {
  // A GTFS-Realtime feed never starts with '{', so any JSON-looking reply up to 1 MiB, after any
  // amount of leading JSON whitespace in its first KiB, is checked (Codex review #454).
  if (bytes.byteLength > JSON_ERROR_MAX_BYTES) return;
  let first = 0;
  while (first < bytes.byteLength && first < JSON_LEAD_SCAN_BYTES && (bytes[first] === 0x20 || bytes[first] === 0x09 || bytes[first] === 0x0a || bytes[first] === 0x0d)) first++;
  const lead = bytes[first];
  if (lead !== 0x7b && lead !== 0x5b) return;
  const decoder = new TextDecoder();
  let parsed: unknown;
  try { parsed = JSON.parse(decoder.decode(bytes)); } catch { /* Not JSON: let the GTFS-Realtime decoder judge it. */ }
  const message = parsed && typeof parsed === 'object' ? (parsed as { errorMessage?: unknown }).errorMessage : undefined;
  if (typeof message === 'string') {
    if (/invalid token/i.test(message)) throw new NjtError('access-denied');
    if (/daily usage limit/i.test(message)) throw new NjtError('rate-limited');
    throw new NjtError('invalid-response');
  }
  // Any reply that really is a JSON object or list is not a feed, whatever it says (Neon review of #454): never save
  // it as bus or train data. A real protobuf never parses as JSON, so this cannot refuse a good feed.
  if (parsed !== null && typeof parsed === 'object') throw new NjtError('invalid-response');
  // The bus alerts archive also refuses any small reply that merely starts like a JSON object.
  if (rejectOtherJson && lead === 0x7b) throw new NjtError('invalid-response');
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
      rejectGtfsRtJsonError(bytes, api === 'bus' && endpoint === 'getAlerts');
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
