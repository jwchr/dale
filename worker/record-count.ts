/** How many records each saved answer held, shown on /v1/collection so a check fails on a source that
 *  saves empty answers instead of passing because saves happen (Control Center, Nov 26, 2026, after
 *  BUSDV2 saved 0 vehicles for hours). Counts only: no IDs, positions or text reach the status page. */
export interface RecordCount {
  /** When the counted answer was received. */
  at: number;
  /** Records in the readable answers; null when none of them could be read. */
  records: number | null;
  /** Answers of this kind inside one poll bundle, and how many of them failed. */
  answers?: number; failed?: number;
  /** The fixed failure code of the last failed answer of this kind in the bundle (such as "timed-out"), so the
   *  status page names why a source shows no records at rush hour without opening the private archive (Control
   *  Center, Dec 2, 2026: vehicle calls showed null at 6, 7 and 5 PM ET). Only short lowercase codes pass. */
  failedWith?: string;
  /** Set when the answer was larger than COUNT_MAX_BYTES and left uncounted (it is still saved). */
  tooLarge?: true;
  /** A successful, zero-byte body. */
  emptyBody?: true;
}

/** Counting decodes and parses the answer in Worker memory, so larger answers are not counted
 *  (Neon Nov27 a). The largest real JSON answers average about 2 MiB (hour ledgers, Nov 26 to 27); 6 MiB
 *  leaves room for those while the decoded text and parsed objects stay far under the 128 MB isolate (Neon Nov27 b). */
/** Failure codes are fixed words like "timed-out" or "http-503"; anything else is left out of the status page. */
const FAILURE_CODE = /^[a-z0-9-]{1,32}$/;

export const COUNT_MAX_BYTES = 6 * 1024 * 1024;

/** A list's length, or the summed lengths of an object's top-level lists ('@' keys such as JSON-LD
 *  @context left out). An object with no list is one record; an empty object, null or a bare value none. */
export function jsonRecords(value: unknown, onEntries?: (entries: unknown[]) => void): number {
  if (Array.isArray(value)) {
    try { onEntries?.(value); } catch { /* Counting is independent of diagnostics. */ }
    return value.length;
  }
  if (!value || typeof value !== 'object') return 0;
  const lists = Object.entries(value).filter(([key, item]) => !key.startsWith('@') && Array.isArray(item)) as [string, unknown[]][];
  if (lists.length) {
    if (onEntries) try {
      onEntries(lists.filter(([key]) => !/^(?:feed.?header|header|timestamp)$/i.test(key)).flatMap(([, list]) => list));
    } catch { /* Counting is independent of diagnostics. */ }
    return lists.reduce((sum, [, item]) => sum + item.length, 0);
  }
  return Object.keys(value).length ? 1 : 0;
}

/** RSS counts its items; JSON as above; anything else is unreadable (null). */
export function textRecords(text: string, onEntries?: (entries: unknown[]) => void): number | null {
  const body = text.replace(/^﻿/, '').trimStart();
  if (body.startsWith('<')) return /<rss\b/i.test(body) ? (body.match(/<item\b/gi) ?? []).length : null;
  try { return jsonRecords(JSON.parse(body), onEntries); } catch { return null; }
}

interface BundleEntry { method?: unknown; source?: unknown; kind?: unknown; mode?: unknown; status?: unknown; text?: unknown }

/** Counts for one saved JSON answer. A poll bundle ({ responses: [...] }) is counted per kind of answer
 *  inside it, keyed `<stream>/<method, source or kind>[:mode]`; any other answer, and a bundle that cannot be
 *  read or holds no named answer, is keyed by its stream. */
interface CountObserver {
  invalid(key: string): void;
  entries(key: string): ((entries: unknown[]) => void) | undefined;
}
export function countJson(stream: string, bytes: Uint8Array, at: number, observe?: CountObserver): Record<string, RecordCount> {
  if (!bytes.byteLength) return { [stream]: { at, records: null, emptyBody: true } };
  if (bytes.byteLength > COUNT_MAX_BYTES) return { [stream]: { at, records: null, tooLarge: true } };
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return { [stream]: { at, records: null } }; }
  if (!stream.endsWith('-poll')) return { [stream]: { at, records: textRecords(text) } };
  let bundle: unknown;
  try { bundle = JSON.parse(text); } catch { return { [stream]: { at, records: null } }; }
  const entries = bundle && typeof bundle === 'object' && Array.isArray((bundle as { responses?: unknown }).responses)
    ? (bundle as { responses: BundleEntry[] }).responses : undefined;
  if (!entries) return { [stream]: { at, records: null } };
  const out: Record<string, RecordCount> = {};
  let unnamed = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') { unnamed = true; continue; }
    const name = [entry.method ?? entry.source ?? entry.kind, entry.mode].filter(part => typeof part === 'string' && part).join(':');
    if (!name) { unnamed = true; continue; }
    const key = `${stream}/${name}`;
    const count = out[key] ??= { at, records: null, answers: 0, failed: 0 };
    count.answers!++;
    if (entry.status !== 'ok') {
      count.failed!++;
      if (typeof entry.status === 'string' && FAILURE_CODE.test(entry.status)) count.failedWith = entry.status;
      continue;
    }
    // A base64 entry (bytes that are not UTF-8) is kept but cannot be counted.
    let onEntries;
    try { onEntries = observe?.entries(key); } catch { /* Counting is independent of diagnostics. */ }
    const records = typeof entry.text === 'string' ? textRecords(entry.text, onEntries) : null;
    if (entry.text === '') count.emptyBody = true;
    else if (records === null) {
      try { observe?.invalid(key); } catch { /* Counting is independent of diagnostics. */ }
    }
    else count.records = (count.records ?? 0) + records;
  }
  for (const count of Object.values(out)) if (count.records !== null) delete count.emptyBody;
  // An empty bundle still replaces the last count, so the status page shows 0, not an old number; answers
  // that name no kind cannot be counted, so they show unknown, not 0 (Neon Nov27 b).
  return Object.keys(out).length ? out : { [stream]: { at, records: unnamed ? null : 0 } };
}
