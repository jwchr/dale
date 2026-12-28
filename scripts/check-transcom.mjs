#!/usr/bin/env node
// One manual look at TRANSCOM's Data Exchange: does the sign-in work, and which roads on the way to the bridge have speeds?
// Three requests, no retry. Never log credentials, the token, a URL that carries it, or raw error text. Speeds are not logged.
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const HOST = 'https://de.infosensedigital.com/ISGDE';
const TIMEOUT_MS = 30_000;
const MAX_TOKEN_BYTES = 16_384, MAX_FEED_BYTES = 40_000_000;
/** The roads the Car tab follows. */
const ROADS = /\bI[- ]?(80|95)\b|\b(GWB|FDR|HHP)\b|George Washington|Henry Hudson|Harlem River|Alexander Hamilton|Cross Bronx|\b(Route|Rt|NJ|US|SR)[- ]?(3|4|9A|17|46|495)\b/i;
const FRESH_MS = 15 * 60_000;

class CheckFailure extends Error {}

async function read(url, options, limit, fetchImpl) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response, bytes;
  try {
    response = await fetchImpl(url, { ...options, redirect: 'error', cache: 'no-store', signal });
    if (response.ok && response.body) {
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) throw new CheckFailure('too-large');
        chunks.push(chunk);
      }
      bytes = Buffer.concat(chunks);
    }
  } catch (error) {
    // A network error can name the address, and the address holds the token.
    throw error instanceof CheckFailure ? error : new CheckFailure(signal.aborted ? 'timed-out' : 'network-error');
  }
  if (response.status === 401 || response.status === 403) throw new CheckFailure('access-denied');
  if (response.status === 429) throw new CheckFailure('rate-limited');
  if (!response.ok || !bytes) throw new CheckFailure('http-error');
  try {
    // The feeds are gzip files, not gzip transfers, so fetch leaves them packed.
    const plain = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: MAX_FEED_BYTES }) : bytes;
    return JSON.parse(plain.toString('utf8'));
  } catch { throw new CheckFailure('unexpected-response'); }
}

/** Every object in the answer that has an ID of its own. The wrapping differs between the two feeds. */
function rowsWithId(value, found = []) {
  if (Array.isArray(value)) for (const item of value) rowsWithId(item, found);
  else if (value && typeof value === 'object') {
    const id = Object.entries(value).find(([key, one]) => /^(link)?_?id$/i.test(key) && (typeof one === 'number' || typeof one === 'string'));
    if (id) found.push({ id: String(id[1]), row: value });
    else for (const item of Object.values(value)) rowsWithId(item, found);
  }
  return found;
}

/** The feed's own words go to a public log: plain characters only, so none can act as a workflow command. */
const plain = (text, length) => String(text).replace(/[^\w &'(),./+-]+/g, ' ').trim().slice(0, length);
/** Only the field names of an answer that is not laid out as expected, so the next try can read it. */
const shape = (value, depth = 0) => Array.isArray(value) ? `[${value.length ? shape(value[0], depth + 1) : ''}]`
  : value && typeof value === 'object' && depth < 8 ? `(${Object.entries(value).slice(0, 25).map(([key, one]) => `${plain(key, 40)} ${shape(one, depth + 1)}`.trim()).join(', ')})` : '';
const words = row => Object.values(row).filter(value => typeof value === 'string').join(' | ');

export async function checkTranscom({ username, password }, fetchImpl, log, now = Date.now()) {
  const signedIn = await read(`${HOST}/api/token/v4/get`, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  }, MAX_TOKEN_BYTES, fetchImpl);
  const token = signedIn?.Entity?.Token;
  if (typeof token !== 'string' || !token.trim()) throw new CheckFailure(signedIn?.StatusCode === 401 ? 'access-denied' : 'unexpected-response');
  log('Sign-in: accepted');
  const feed = name => read(`${HOST}/compressed/getFeed/${name}?token=${encodeURIComponent(token)}`, {}, MAX_FEED_BYTES, fetchImpl);
  const rows = async name => {
    const answer = await feed(name), found = rowsWithId(answer);
    if (!found.length) { log(`${name} has no rows with an ID. Its fields: ${shape(answer).slice(0, 1500)}`); throw new CheckFailure('unexpected-response'); }
    return found;
  };
  const links = await rows('LINK_MASTERJSON');
  const times = new Map((await rows('LINK_CONDITIONJSON')).map(({ id, row }) => [id, row]));
  const isFresh = id => { const age = now - Date.parse(times.get(id)?.asOf); return age > -FRESH_MS && age < FRESH_MS; };
  log(`Road links: ${links.length}. With a time from the last 15 minutes: ${links.filter(({ id }) => isFresh(id)).length}.`);
  log(`Link fields: ${plain(Object.keys(links[0].row).join(', '), 600)}`);
  log(`Time fields: ${plain(Object.keys([...times.values()][0]).join(', '), 600)}`);
  // Every road by name, so one that goes by another name (a turnpike, a parkway) is not missed.
  const roads = new Map();
  for (const { id, row } of links) {
    const name = plain(row.RoadName ?? 'no name', 60), road = roads.get(name) ?? { links: 0, live: 0 };
    roads.set(name, { links: road.links + 1, live: road.live + (isFresh(id) ? 1 : 0) });
  }
  log(`Roads: ${roads.size}`);
  for (const [name, { links: all, live }] of [...roads].sort(([a], [b]) => a.localeCompare(b)).slice(0, 300)) log(`${name}: ${live} live of ${all}`);
  if (roads.size > 300) log(`${roads.size - 300} more roads are not listed.`);
  const ours = links.filter(({ row }) => ROADS.test(words(row)));
  log(`Links that name a road on the way: ${ours.length}`);
  for (const { id, row } of ours.slice(0, 400)) log(`${isFresh(id) ? 'live' : 'no time'}  ${plain(id, 20)}  ${plain(words(row), 220)}`);
  if (ours.length > 400) log(`${ours.length - 400} more are not listed.`);
  log('Data: TRANSCOM, provided as is, with no warranty of accuracy, completeness or timeliness.');
}

export async function runTranscomCheck(env = process.env, fetchImpl = globalThis.fetch, log = console.log) {
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REPOSITORY !== 'jwchr/dale') {
    log('Run this check through the manual Dale workflow on main. No request was sent.');
    return 2;
  }
  const username = env.TRANSCOM_USERNAME?.trim(), password = env.TRANSCOM_PASSWORD;
  if (!username || !password?.trim()) { log('configuration-missing'); return 2; }
  try { await checkTranscom({ username, password }, fetchImpl, log); return 0; } catch (error) {
    log(error instanceof CheckFailure ? `Stopped: ${error.message}` : 'Stopped: failed unexpectedly. No details are logged.');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runTranscomCheck();
