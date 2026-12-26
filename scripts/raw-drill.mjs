// Node 24. Set DALE_READER_PORT and DALE_READER_TOKEN for the private local reader.
// node scripts/raw-drill.mjs --days=2026-12-24,2026-12-25 --per-feed=3
// --per-feed=all checks every answer, and --feed=weather-poll only that feed.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { RAW_PACK_MAX_BYTES, RAW_PACK_NAME, RAW_PACK_QUARTER_MS, readRawPack } from '../src/domain/rawPack.ts';

const MANIFEST = '.manifest.json';
const SINGLE = /^(\d{13})-(?:([A-Za-z0-9_-]+)-)?([a-f0-9]{64})\.(?:pb|json)\.gz$/;
// No saved answer unpacks to anywhere near this, so a damaged manifest cannot ask for all of the memory.
const MAX_RAW = 64_000_000;
const FEED = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const utcDay = at => new Date(at).toISOString().slice(0, 10);
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
  && Number.isFinite(Date.parse(day)) && utcDay(Date.parse(day)) === day;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const counts = () => ({ checked: 0, bad: 0, reasons: {} });
const report = (reason) => ({ feeds: Object.create(null), reasons: reason ? { [reason]: 1 } : {} });

function tally(counter, reason) {
  counter.checked++;
  if (reason) {
    counter.bad++;
    counter.reasons[reason] = (counter.reasons[reason] ?? 0) + 1;
  }
}

function sample(limit, random) {
  let seen = 0;
  const items = [];
  return { items, offer(make) {
    const i = seen++ < limit ? seen - 1 : Math.floor(random() * seen);
    if (i < limit) items[i] = make();
  } };
}

function verify(gzip, manifest, feed, at, sha256) {
  if (manifest?.v !== 1 || manifest.feed !== feed || manifest.receivedAt !== at
    || !Number.isSafeInteger(manifest.rawBytes) || manifest.rawBytes < 0 || manifest.rawBytes > MAX_RAW
    || gzip.byteLength !== manifest.gzipBytes || !gzip.byteLength) return 'bundle-invalid';
  if (manifest.sha256 !== sha256 || hash(gzip) !== manifest.gzipSHA256) return 'checksum-mismatch';
  let raw;
  try { raw = gunzipSync(gzip, { maxOutputLength: Math.max(1, manifest.rawBytes) }); }
  catch { return 'bundle-invalid'; }
  if (raw.byteLength !== manifest.rawBytes || hash(raw) !== sha256) return 'checksum-mismatch';
}

async function checkSingle(bucket, prefix, name, feed, day) {
  const match = SINGLE.exec(name);
  if (!match || utcDay(Number(match[1])) !== day) return 'bundle-invalid';
  const key = prefix + name;
  const bytes = await bucket.get(key + MANIFEST);
  if (bytes === null) return 'manifest-missing';
  let manifest;
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return 'bundle-invalid'; }
  if (manifest?.label !== match[2]) return 'bundle-invalid';
  const gzip = await bucket.get(key);
  if (gzip === null) return 'bundle-missing';
  return verify(gzip, manifest, feed, Number(match[1]), match[3]);
}

async function packAnswers(bucket, prefix, name, feed, day) {
  const match = RAW_PACK_NAME.exec(name);
  if (!match) return 'bundle-invalid';
  const first = Number(match[1]), last = Number(match[2]);
  const bytes = await bucket.get(prefix + name);
  if (bytes === null) return 'bundle-missing';
  if (bytes.byteLength > RAW_PACK_MAX_BYTES) return 'bundle-invalid';
  if (hash(bytes) !== match[3]) return 'checksum-mismatch';
  try {
    const pack = readRawPack(bytes);
    if (pack.feed === feed && utcDay(first) === day && pack.answers[0].manifest.receivedAt === first
      && pack.answers.at(-1).manifest.receivedAt === last
      && Math.floor(first / RAW_PACK_QUARTER_MS) === Math.floor(last / RAW_PACK_QUARTER_MS)) return pack.answers;
  } catch { /* A malformed index is a failed check. */ }
  return 'bundle-invalid';
}

async function dayFiles(bucket, prefix) {
  const feeds = new Map(), cursors = new Set();
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const key of page.keys) {
      if (!key.startsWith(prefix)) continue;
      const [feed, name, extra] = key.slice(prefix.length).split('/');
      if (!FEED.test(feed) || !name || extra !== undefined || feed === 'ledgers' || feed.startsWith('static-')) continue;
      const packed = name.endsWith('.pack');
      if (!packed && !name.endsWith('.gz') && !name.endsWith(MANIFEST)) continue;
      if (!feeds.has(feed)) feeds.set(feed, { single: new Set(), packed: new Set() });
      if (packed) feeds.get(feed).packed.add(name);
      else feeds.get(feed).single.add(name.endsWith(MANIFEST) ? name.slice(0, -MANIFEST.length) : name);
    }
    cursor = page.cursor;
    if (cursor && cursors.has(cursor)) throw new Error('reader-failed');
    cursors.add(cursor);
  } while (cursor);
  return feeds;
}

export async function drill({ bucket, days, perFeed, feed: only, random = Math.random }) {
  if (!Array.isArray(days) || !days.length || !days.every(validDay)
    || (perFeed !== Infinity && !Number.isSafeInteger(perFeed)) || perFeed <= 0
    || (only !== undefined && !FEED.test(only))) return report('invalid-arguments');
  const result = report();
  for (const day of new Set(days)) {
    const prefix = `raw/v1/${day}/`;
    let feeds;
    try { feeds = await dayFiles(bucket, prefix); }
    catch {
      result.reasons['reader-failed'] = (result.reasons['reader-failed'] ?? 0) + 1;
      continue;
    }
    for (const [feed, names] of feeds) {
      if (only !== undefined && feed !== only) continue;
      const counters = result.feeds[feed] ??= { single: counts(), packed: counts() };
      const path = prefix + feed + '/';
      const singles = sample(perFeed, random);
      for (const name of names.single) singles.offer(() => name);
      for (const name of singles.items) {
        try { tally(counters.single, await checkSingle(bucket, path, name, feed, day)); }
        catch { tally(counters.single, 'reader-failed'); }
      }
      const check = ({ gzip, manifest }) =>
        tally(counters.packed, verify(gzip, manifest, feed, manifest.receivedAt, manifest.sha256));
      const packed = sample(perFeed, random);
      for (const name of names.packed) {
        let answers;
        try { answers = await packAnswers(bucket, path, name, feed, day); }
        catch { answers = 'reader-failed'; }
        if (typeof answers === 'string') tally(counters.packed, answers);
        else if (perFeed === Infinity) answers.forEach(check);
        // Keep only sampled slices so a sample does not pin an entire pack in memory.
        else for (const { gzip, manifest } of answers) packed.offer(() => ({ gzip: new Uint8Array(gzip), manifest }));
      }
      packed.items.forEach(check);
    }
  }
  return result;
}

export async function runRawDrillCli(args, env, request = fetch, print = console.log) {
  let result;
  try {
    const { values } = parseArgs({ args, options: { days: { type: 'string' }, 'per-feed': { type: 'string' }, feed: { type: 'string' } } });
    const port = env.DALE_READER_PORT, token = env.DALE_READER_TOKEN;
    if (!/^\d{1,5}$/.test(port ?? '') || Number(port) < 1 || Number(port) > 65535 || !token
      || !/^(?:\d+|all)$/.test(values['per-feed'] ?? '')) throw new Error('invalid-arguments');
    const read = async (endpoint, params) => {
      const url = new URL(endpoint, `http://127.0.0.1:${port}`);
      for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
      const response = await request(url, { headers: { 'x-reader-token': token }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (response.ok) return response;
      await response.body?.cancel();
      if (endpoint !== '/get' || response.status !== 404) throw new Error('reader-failed');
    };
    const bucket = {
      async list(params) {
        const page = await (await read('/list', params)).json();
        // The reader answers { objects: [[key, size], ...], cursor? }; a cursor means there is more to list.
        if (!Array.isArray(page?.objects) || !page.objects.every(row => Array.isArray(row) && typeof row[0] === 'string')
          || (page.cursor !== undefined && (typeof page.cursor !== 'string' || !page.cursor))) throw new Error('reader-failed');
        return { keys: page.objects.map(row => row[0]), cursor: page.cursor };
      },
      async get(key) {
        const response = await read('/get', { key });
        if (!response) return null;
        if (!response.body) return new Uint8Array(0);
        // Counted while it arrives: a damaged object must not fill the memory before its size is checked.
        const parts = [];
        let size = 0;
        for await (const part of response.body) {
          size += part.byteLength;
          if (size > MAX_RAW) throw new Error('reader-failed');
          parts.push(part);
        }
        const joined = Buffer.concat(parts, size);
        return new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength);
      },
    };
    result = await drill({ bucket, days: values.days?.split(','),
      perFeed: values['per-feed'] === 'all' ? Infinity : Number(values['per-feed']), feed: values.feed });
  } catch { result = report('invalid-arguments'); }
  print(JSON.stringify(result));
  const kinds = Object.values(result.feeds).flatMap(feed => [feed.single, feed.packed]);
  return Number(Object.keys(result.reasons).length > 0 || kinds.some(counter => counter.bad) || !kinds.some(counter => counter.checked));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runRawDrillCli(process.argv.slice(2), process.env);
}
