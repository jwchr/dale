// Sets or clears the plain-text ARRIVAL_BACKFILL lease (docs/ARRIVAL_CONFIDENCE.md, "How to run it").
// Manual main-only. Changes only that one setting; code, runtime and every other binding must stay identical.
// No NJ Transit request, no secret value read or printed.
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { waitForReadiness } from './collection-readiness.mjs';
import { liveApiUrl } from '../src/domain/liveBus.ts';
import { parseBackfillLease } from '../src/domain/backfillLease.ts';
import { readActiveWorkerIdentity, workerProofDiagnostic } from './worker-content-identity.mjs';

export const FLAG = 'ARRIVAL_BACKFILL';
const HOUR = 3_600_000;
// The Worker refuses a lease more than 48 hours away; dry run gets 24 hours, apply and check 46 (room for clock skew).
export const LEASE_MS = { 'dry-run': 24 * HOUR, apply: 46 * HOUR, check: 46 * HOUR };
const REASONS = new Set(['manual-main-required', 'configuration-invalid', 'health-unavailable', 'lease-precondition', 'identity-changed', 'lease-setting-unverified', 'lease-preservation-unverified']);
class LeaseFailure extends Error { constructor(reason) { super('arrival-backfill-lease-failed'); this.reason = REASONS.has(reason) ? reason : 'unexpected-failure'; } }
const failure = reason => new LeaseFailure(reason);
export function safeLeaseFailure(error) {
  const proof = workerProofDiagnostic(error);
  return error instanceof LeaseFailure ? error.reason : proof ? proof.reason : ['TimeoutError', 'AbortError'].includes(error?.name) ? 'request-timeout' : 'unexpected-failure';
}
const byName = list => [...list].sort((a, b) => a.name.localeCompare(b.name));

/** mode: 'dry-run' | 'apply' | 'check' sets a new lease, from `firstDay` (YYYY-MM-DD) when one is given; 'clear' removes it. Returns the new lease text, or null when cleared. */
export async function setArrivalBackfillLease(env, mode, { firstDay = '', fetchImpl = fetch, clock = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REPOSITORY !== 'jwchr/dale') throw failure('manual-main-required');
  const url = liveApiUrl(env.DALE_WORKER_URL);
  if (!url || !env.CLOUDFLARE_ACCOUNT_ID || !env.CLOUDFLARE_API_TOKEN || !['dry-run', 'apply', 'check', 'clear'].includes(mode)) throw failure('configuration-invalid');
  // The Worker's own rule decides whether the lease is one it will follow, so a mistyped day never becomes a lease that does nothing.
  const text = `${mode}:${clock() + (LEASE_MS[mode] ?? 0)}${firstDay ? ':' + firstDay : ''}`;
  if (mode === 'clear' ? firstDay : !parseBackfillLease(text)) throw failure('configuration-invalid');
  const identity = () => readActiveWorkerIdentity(env, { fetchImpl });
  const health = async () => {
    const response = await fetchImpl(url + '/v1/collection', { signal: AbortSignal.timeout(15_000), redirect: 'error', cache: 'no-store' });
    if (!response.ok) throw failure('health-unavailable');
    return (await response.json()).collection;
  };
  const before = await identity();
  const plain = (name, text) => before.bindings.some(b => b.name === name && b.type === 'plain_text' && b.text === text);
  const flags = before.bindings.filter(b => b.name === FLAG);
  if (flags.length > 1 || flags.some(b => b.type !== 'plain_text') || (mode === 'clear' ? flags.length === 0 : flags.length > 0)) throw failure('lease-precondition');
  // The backfill runs only inside an enabled collector (worker/service.ts). Requiring EARLIER_BUSES=public also proves the
  // Worker already runs the deploy that added this switch, so a lease never rides on an older Worker. These checks apply
  // only to setting a lease: clearing must still work after collection was stopped or turned unhealthy, or the leftover
  // lease would block every later deploy (Codex and CodeRabbit on #386).
  if (mode !== 'clear') {
    const first = await health();
    if (first?.enabled !== true || first.error || !plain('HISTORY_COLLECTION', 'enabled') || !plain('EARLIER_BUSES', 'public')) throw failure('lease-precondition');
  }
  const lease = mode === 'clear' ? null : text;
  const kept = before.bindings.filter(b => b.name !== FLAG);
  const expected = byName(lease ? [...kept, { name: FLAG, type: 'plain_text', text: lease }] : kept);
  if (!isDeepStrictEqual(before, await identity())) throw failure('identity-changed');
  const form = new FormData();
  form.set('settings', JSON.stringify({ bindings: [...kept.map(b => ({ name: b.name, type: 'inherit' })), ...(lease ? [{ name: FLAG, type: 'plain_text', text: lease }] : [])] }));
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/dale-live/settings`, {
    method: 'PATCH', headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, body: form,
    signal: AbortSignal.timeout(20_000), redirect: 'error', cache: 'no-store',
  });
  if (!response.ok || (await response.json()).success !== true) throw failure('lease-setting-unverified');
  const settled = await waitForReadiness(async () => {
    const current = await identity();
    if (!isDeepStrictEqual(current.content, before.content) || !isDeepStrictEqual(current.runtime, before.runtime)) throw failure('lease-preservation-unverified');
    if (isDeepStrictEqual(byName(current.bindings), expected)) return current;
    if (isDeepStrictEqual(current.bindings, before.bindings)) return undefined; // not yet propagated
    throw failure('lease-preservation-unverified');
  }, { clock, sleep });
  if (!settled) throw failure('lease-setting-unverified');
  return lease;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const lease = await setArrivalBackfillLease(process.env, process.argv[2], { firstDay: process.argv[3] ?? '' });
    console.log(lease ? `Backfill lease set: ${lease.split(':')[0]} until ${new Date(Number(lease.split(':')[1])).toISOString()}. Watch /v1/collection arrivalConfidence.backfill until state is done; the Worker may take up to five minutes to pick it up.`
      : 'Backfill lease removed; code, runtime and every other setting unchanged. Normal Worker deploys can run again.');
  } catch (error) {
    const reason = safeLeaseFailure(error);
    // Only failures raised before the settings change can promise nothing changed (CodeRabbit on #386).
    const untouched = ['manual-main-required', 'configuration-invalid', 'health-unavailable', 'lease-precondition', 'identity-changed'].includes(reason);
    console.error('Backfill lease diagnostic: reason=' + reason + (untouched ? '. Nothing was changed' : '. The lease may have changed and the other settings were not verified; check the Worker settings before any deploy') + '; credentials and raw responses omitted.');
    process.exitCode = 1;
  }
}
