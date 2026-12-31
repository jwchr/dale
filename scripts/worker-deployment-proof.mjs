import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MAX_WORKER_BYTES, readActiveWorkerIdentity, workerContentIdentity, workerProofError, workerContentComparison } from './worker-content-identity.mjs';
// The uploaded Worker must carry exactly the reviewed raw switches. The pack writer is off, or holds
// every polled feed (step 4 in docs/plans/2026-12-25-raw-packs.md), or, until this is live, all of them but busdv-poll.
export const RAW_SWITCHES = ['RAW_ARCHIVE', 'RAW_OVERFLOW', 'RAIL_GTFSRT_RAW', 'RAILDATA_RAW', 'BUSDV_RAW', 'TRAFFIC_RAW', 'WEATHER_RAW', 'RAW_PACKS'];
const RAW_PACKS_BEFORE = 'weather-poll,traffic-poll,getVehiclePositions,getTripUpdates,getAlerts,rail-getVehiclePositions,rail-getTripUpdates,rail-getAlerts,raildata-poll';
export const RAW_PACK_FEEDS = `${RAW_PACKS_BEFORE},busdv-poll`;
export const rawSwitchValueOk = (name, value) => name === 'RAW_PACKS' ? ['', RAW_PACKS_BEFORE, RAW_PACK_FEEDS].includes(value)
  : value === 'enabled' || (name === 'RAW_OVERFLOW' && value === 'off');
export const rawSwitchesOk = (bindings, vars) => RAW_SWITCHES.every(name => {
  const found = bindings.filter(b => b.name === name);
  if (vars === undefined) return found.every(b => b.type === 'plain_text' && rawSwitchValueOk(name, b.text)) && found.length <= 1;
  return vars[name] === undefined ? found.length === 0 : rawSwitchValueOk(name, vars[name]) && found.length === 1 && found[0].type === 'plain_text' && found[0].text === vars[name];
});
// LIVE_GATES is a plain variable, 'off' or 'enabled' (Jeff, Nov 26, 2026: "let's get the gate data into the app asap").
// With `expected`, the binding must be exactly that reviewed config value.
export const gateSwitchOk = (bindings, expected) => {
  const found = bindings.filter(b => b.name === 'LIVE_GATES');
  if (expected !== undefined) return found.length === 1 && found[0].type === 'plain_text' && found[0].text === expected;
  return found.length <= 1 && found.every(b => b.type === 'plain_text' && (b.text === 'off' || b.text === 'enabled'));
};
// EARLIER_BUSES (Buses that just left, #263; Jeff, Dec 3, 2026: "I authorize those things") is absent or the plain variable 'public'.
// With `expected` (the reviewed worker/wrangler.jsonc value, or undefined for absent) the binding must be exactly that.
export const earlierBusesOk = (bindings, ...expected) => {
  const found = bindings.filter(b => b.name === 'EARLIER_BUSES');
  if (expected.length) return expected[0] === undefined ? found.length === 0 : expected[0] === 'public' && found.length === 1 && found[0].type === 'plain_text' && found[0].text === 'public';
  return found.length <= 1 && found.every(b => b.type === 'plain_text' && b.text === 'public');
};
// An on-switch is absent or the plain variable 'on'.
// With `expected` (the reviewed worker/wrangler.jsonc value, or undefined for absent) the binding must be exactly that.
const onSwitchOk = name => (bindings, ...expected) => {
  const found = bindings.filter(b => b.name === name);
  if (expected.length) return expected[0] === undefined ? found.length === 0 : expected[0] === 'on' && found.length === 1 && found[0].type === 'plain_text' && found[0].text === 'on';
  return found.length <= 1 && found.every(b => b.type === 'plain_text' && b.text === 'on');
};
// Trouble Tracker (#380; Jeff, Dec 3, 2026: "Yes, please fix everything. Approved.").
export const transitTroubleOk = onSwitchOk('TRANSIT_TROUBLE');
// GPS from NJ Transit's second bus feed when the main feed drops a bus (docs/plans/2026-12-25-midnight-gps.md).
export const secondFeedGpsOk = onSwitchOk('SECOND_FEED_GPS');
// The per-address request limit (roadmap B7). Before an upload any earlier limit, or none, is fine, so its numbers can change later.
// After it, `expected` (the reviewed worker/wrangler.jsonc entry) must be live exactly.
export const publicReadsOk = (bindings, expected) => {
  const found = bindings.filter(b => b.name === 'PUBLIC_READS');
  if (!expected) return found.length <= 1 && found.every(b => b.type === 'ratelimit');
  return found.length === 1 && found[0].type === 'ratelimit' && String(found[0].namespace_id) === expected.namespace_id
    && found[0].simple?.limit === expected.simple.limit && found[0].simple?.period === expected.simple.period;
};
/** The reviewed file's own entry, checked before anything is uploaded. The refusal tells the page to wait 60 seconds, so the
 *  counter must reset every 60; Cloudflare wants the namespace as digits in quotes. */
export const readLimitConfigOk = entry => /^[1-9]\d*$/.test(typeof entry?.namespace_id === 'string' ? entry.namespace_id : '')
  && Number.isSafeInteger(entry.simple?.limit) && entry.simple.limit >= 60 && entry.simple.period === 60;
// Fast chargers come from the private Dale Drive Worker (D132), through its one named entrypoint. Without that name the binding
// would reach the whole of Dale Drive, so nothing else is accepted, before an upload (when it may still be missing) or after it.
const CHARGERS = { service: 'dale-drive', entrypoint: 'NearbyChargers' };
export const chargersOk = (bindings, expected) => {
  const found = bindings.filter(b => b.name === 'CHARGERS');
  return found.length <= 1 && (!expected || found.length === 1)
    && found.every(b => b.type === 'service' && b.service === CHARGERS.service && b.entrypoint === CHARGERS.entrypoint);
};
export const chargersConfigOk = services => isDeepStrictEqual(services, [{ binding: 'CHARGERS', ...CHARGERS }]);
export async function verifyUploadedWorker(env, directory, before, options, transition) {
  // Current reviewed bundle has one ESM file; its source map and pinned Wrangler README are not uploaded.
  // Any new auxiliary module requires explicit reviewed manifest support.
  const files = readdirSync(directory);
  if (!files.includes('index.js') || files.some(name => !['index.js', 'index.js.map', 'README.md'].includes(name))
    || files.some(name => !lstatSync(join(directory, name)).isFile() || (name === 'index.js' && lstatSync(join(directory, name)).size > MAX_WORKER_BYTES))) throw workerProofError('worker-upload-artifact-invalid');
  if (files.includes('README.md')) {
    const readme = join(directory, 'README.md');
    if (lstatSync(readme).size > 512 || !/^This folder contains the built output assets for the worker "dale-live" generated at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.$/.test(readFileSync(readme, 'utf8'))) throw workerProofError('worker-upload-artifact-invalid');
  }
  const form = new FormData();
  form.set('index.js', new Blob([readFileSync(join(directory, 'index.js'))], { type: 'application/javascript+module' }), 'index.js');
  const response = new Response(form); response.headers.set('cf-entrypoint', 'index.js');
  const expected = await workerContentIdentity(response);
  const current = await readActiveWorkerIdentity(env, options);
  // The declared mode variables and raw switches are checked by name and value by the caller; every other binding must be unchanged.
  if (!gateSwitchOk(before.bindings) || !gateSwitchOk(current.bindings)) throw workerProofError('worker-upload-bindings-mismatch');
  if (!publicReadsOk(before.bindings) || !publicReadsOk(current.bindings)) throw workerProofError('worker-upload-bindings-mismatch');
  if (!chargersOk(before.bindings) || !chargersOk(current.bindings)) throw workerProofError('worker-upload-bindings-mismatch');
  const others = bindings => bindings.filter(b => b.name !== 'LIVE_GATES' && b.name !== 'HISTORY_COLLECTION' && b.name !== 'ARRIVAL_CONFIDENCE' && b.name !== 'EARLIER_BUSES' && b.name !== 'TRANSIT_TROUBLE' && b.name !== 'SECOND_FEED_GPS' && b.name !== 'PUBLIC_READS' && b.name !== 'CHARGERS' && !RAW_SWITCHES.includes(b.name));
  if (!isDeepStrictEqual(expected, current.content)) {
    console.error(`Upload module comparison: ${JSON.stringify(workerContentComparison(expected, current.content))}`);
    throw workerProofError('worker-upload-content-mismatch');
  }
  if (!isDeepStrictEqual(transition?.runtime ?? before.runtime, current.runtime)) throw workerProofError('worker-upload-runtime-mismatch');
  let actual = others(current.bindings);
  if (transition?.newRoutingGate) {
    const gate = actual.filter(b => b.name === 'ROUTING_GATE');
    if (gate.length !== 1 || gate[0].type !== 'durable_object_namespace' || !gate[0].namespace_id) throw workerProofError('worker-upload-bindings-mismatch');
    actual = actual.filter(b => b.name !== 'ROUTING_GATE');
  }
  if (!isDeepStrictEqual(others(before.bindings), actual)) throw workerProofError('worker-upload-bindings-mismatch');
  return current;
}
