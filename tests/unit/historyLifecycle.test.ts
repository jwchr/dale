import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryJournal } from '../../worker/history-journal';
import { createFeedClass } from '../../worker/service';
// @ts-expect-error Native deployment helper intentionally has no declaration.
import { disabledArchiveEvidence, preservesArchiveEvidence } from '../../scripts/disabled-archive-evidence.mjs';
import { liveDataset as ds, NOW, binaryFeed, vehicle, update } from '../helpers/liveBus';
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function harness(enabled = true, blocked?: Promise<void>) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  let now = NOW, alarmAt: number | null = null;
  const saved = new Map<string, unknown>(), calls: string[] = [];
  const storage = {
    sql: { get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * Number(db.prepare('PRAGMA page_size').get()!.page_size); }, exec(query: string, ...bindings: (string | number | null)[]) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[]; return { toArray: () => rows };
    } },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(saved.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { saved.set(key, structuredClone(value)); },
    getAlarm: async () => alarmAt,
    setAlarm: async (at: number) => { alarmAt = at; },
    deleteAlarm: async () => { alarmAt = null; },
  };
  const net = (async (url: RequestInfo | URL) => {
    const endpoint = String(url).split('/').pop()!; calls.push(endpoint);
    if (endpoint === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: 'private-test-token' });
    if (blocked) await blocked;
    const seconds = Math.floor(now / 1000);
    return new Response(new Uint8Array(binaryFeed([{ id: endpoint,
      ...(endpoint === 'getVehiclePositions' ? { vehicle: vehicle({ timestamp: seconds - 1 }) } : { tripUpdate: update({ timestamp: seconds - 1 }) }),
    }], { timestamp: seconds - 1 })).buffer);
  }) as typeof fetch;
  const ctx = { storage, blockConcurrencyWhile: async <T,>(callback: () => Promise<T>) => callback() };
  const Feed = createFeedClass(ds, net, () => now);
  const env = { NJT_API_USERNAME: 'synthetic', NJT_API_PASSWORD: 'synthetic', HISTORY_COLLECTION: enabled ? 'enabled' : 'disabled',
    FEED: { idFromName: () => 'one', get: () => object } };
  const object = new Feed(ctx, env);
  const collection = async (target = object) => (await target.fetch(new Request('https://test/v1/collection'))).json();
  const health = async (target = object) => (await collection(target)).collection;
  return { object, env, Feed, ctx, db, calls, health, collection, clock: (value: number) => { now = value; },
    alarm: async (target = object) => { alarmAt = null; await target.alarm(); } };
}
describe('collector and existing relay lifecycle', () => {
  it('restoration accepts the real disabled service schema without invented archive counters or archive I/O', async () => {
    const h = harness(false); await h.health();
    let archiveCalls = 0;
    const env = { ...h.env, HISTORY_ARCHIVE: {
      put: async () => { archiveCalls++; throw new Error('disabled archive write forbidden'); },
      get: async () => { archiveCalls++; throw new Error('disabled archive read forbidden'); },
    } };
    const stopped = new h.Feed(h.ctx, env);
    const before = await h.health(stopped);
    expect(before.archive).toEqual({ configured: true, enabled: false });
    const evidence = disabledArchiveEvidence(before.archive);
    expect(evidence).toEqual({ kind: 'unreported' });
    expect(evidence).not.toHaveProperty('verifiedObjects');
    expect(evidence).not.toHaveProperty('reservedBytes');
    h.clock(NOW + 35_000); await h.alarm(stopped);
    const after = await h.health(stopped);
    expect(preservesArchiveEvidence(evidence, disabledArchiveEvidence(after.archive))).toBe(true);
    expect(after).toMatchObject({ enabled: false, reason: 'disabled', alarmAt: null, observations: before.observations, batches: before.batches, bytes: before.bytes });
    expect(h.calls).toEqual([]); expect(archiveCalls).toBe(0);
  });
  it('starts explicitly, collects without demand, survives eviction and stops on disabled deployment', async () => {
    const h = harness();
    expect(await h.health()).toMatchObject({ enabled: true, observations: 0, reason: 'starting' }); expect(h.calls).toEqual([]);
    await h.alarm(); expect(h.calls).toHaveLength(3);
    const before = await h.health(); expect(before).toMatchObject({ observations: 1, batches: 1, reason: 'collecting' });
    const resumed = new h.Feed(h.ctx, h.env);
    expect((await h.health(resumed)).alarmAt).toBe(before.alarmAt);
    h.clock(NOW + 30_000); await h.alarm(resumed);
    expect((await h.health(resumed)).observations).toBe(2); expect(h.calls).toHaveLength(5);
    const stopped = new h.Feed(h.ctx, { ...h.env, HISTORY_COLLECTION: 'disabled' });
    expect(await h.health(stopped)).toMatchObject({ enabled: false, reason: 'disabled', alarmAt: null, observations: 2 });
    h.clock(NOW + 60_000); await h.alarm(stopped); expect(h.calls).toHaveLength(5);
  });
  it('coalesces a demand refresh with a concurrent alarm instead of polling or recording twice', async () => {
    let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
    const h = harness(true, blocked); await h.health();
    const demand = h.object.fetch(new Request('https://test/v1/status'));
    await expect.poll(() => h.calls.length).toBe(3);
    const alarm = h.alarm(); release(); await Promise.all([demand, alarm]);
    expect(h.calls).toHaveLength(3); expect(await h.health()).toMatchObject({ observations: 1, batches: 1 });
  });
  it('never starts background requests while disabled and never offers a public start endpoint', async () => {
    const h = harness(false); await h.health(); await h.alarm();
    expect(h.calls).toEqual([]); expect(await h.health()).toMatchObject({ enabled: false, alarmAt: null });
  });
  it('pauses background polling on the journal budget without disabling ordinary live reads', async () => {
    const h = harness(); await h.health();
    h.db.prepare('UPDATE dale_history_budget SET reserved=?').run(1_000_000);
    await h.alarm(); expect(h.calls).toEqual([]);
    expect(await h.health()).toMatchObject({ enabled: true, reason: 'quota-paused', observations: 0, alarmAt: Date.parse('2026-11-05T00:00:00Z') });
    await h.object.fetch(new Request('https://test/v1/status')); expect(h.calls).toHaveLength(3);
    expect((await h.health()).observations).toBe(0);
  });

  it('keeps the journal limit across UTC midnight, a healthy poll and a cold start from legacy state', async () => {
    const h = harness(), midnight = Date.parse('2026-11-05T00:00:00Z'), at = midnight - 30_000;
    h.clock(at);
    const initial = await h.collection();
    expect(initial.limits).toEqual({ lastBoardIndexFailureAt: null, lastBoardUnansweredAt: null, earlierBuses: { lastSuccessAt: null, lastRefusal: null },
      droppedBatches: { count: 0, lastAt: null }, roadTimes: { lastRefusal: null }, lastLimit: null });
    h.db.prepare('UPDATE dale_history_budget SET reserved=?').run(1_000_000);
    await h.alarm();
    h.clock(midnight);
    const restarted = new h.Feed(h.ctx, h.env);
    await h.alarm(restarted);
    const result = await h.collection(new h.Feed(h.ctx, h.env));
    expect(result.collection.reason).toBe('collecting');
    expect(result.limits).toEqual({ ...initial.limits, lastLimit: { job: 'bus-history', reason: 'quota-paused', at } });
  });

  it('keeps Earlier buses’ refusal on restart and records its next successful checkpoint', async () => {
    const h = harness(), env = { ...h.env, EARLIER_BUSES: 'public' };
    // The saved relay and history rows predate the new fields.
    await h.alarm();
    const worker = new h.Feed(h.ctx, env);
    const original = HistoryJournal.prototype.reserveSpareWrites;
    const refuseOnce = vi.spyOn(HistoryJournal.prototype, 'reserveSpareWrites').mockImplementation(function (this: HistoryJournal, ...args) {
      return refuseOnce.mock.calls.length === 1 ? false : original.apply(this, args);
    });
    const refusedAt = NOW + 30_000;
    try { h.clock(refusedAt); await h.alarm(worker); } finally { refuseOnce.mockRestore(); }
    const refusal = { reason: 'write-budget', at: refusedAt };
    const stopped = (await h.collection(worker)).limits;
    expect(stopped.earlierBuses).toEqual({ lastSuccessAt: null, lastRefusal: refusal });
    expect(stopped.lastLimit).toEqual({ job: 'earlier-buses', ...refusal });
    // The next poll's own save carries the refusal, so it survives a restart without a write of its own.
    const savedAt = NOW + 60_000;
    h.clock(savedAt); await h.alarm(worker);
    const saved = (await h.ctx.storage.get<Record<string, unknown>>('state-v1'))!;
    const privateFields = { sourceReference: 'synthetic private reference' };
    await h.ctx.storage.put('state-v1', { ...saved, earlierRefusal: { ...saved.earlierRefusal as object, ...privateFields },
      lastLimit: { ...saved.lastLimit as object, ...privateFields } });
    const restarted = (await h.collection(new h.Feed(h.ctx, env))).limits;
    expect(restarted.earlierBuses).toEqual({ lastSuccessAt: savedAt, lastRefusal: refusal });
    expect(restarted.lastLimit).toEqual({ job: 'earlier-buses', ...refusal });
  });

});

describe('owner-bounded three-minute five-second cadence test',()=>{
 it('uses the same native poll owner, survives restart without renewal, and returns to 30 seconds while ON',async()=>{
  const h=harness();await h.health();
  const env={...h.env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+180000)};
  let active=new h.Feed(h.ctx,env);
  expect((await h.health(active)).effectiveIntervalMs).toBe(5000);
  for(let i=0;i<36;i++){
   h.clock(NOW+i*5000);
   if(i===8)active=new h.Feed(h.ctx,env);
   await h.alarm(active);
  }
  expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(36);
  expect(h.calls.filter(c=>c==='authenticateUser')).toHaveLength(1);
  const exhausted=await h.health(active);
  expect(exhausted.cadenceTest).toMatchObject({expiresAt:NOW+180000,attempts:36,summary:{polls:36,upstreamVehicleAttempts:36}});
  expect(JSON.stringify(exhausted)).not.toMatch(/bus-A|cadenceClocks|tripInstanceId|latitude|longitude/);
  expect(exhausted).toMatchObject({enabled:true,effectiveIntervalMs:30000,batches:36});
  h.clock(NOW+180000);active=new h.Feed(h.ctx,env);await h.alarm(active);
  expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(36);
  h.clock(NOW+210000);await h.alarm(active);
  expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(37);
  expect((await h.health(active)).effectiveIntervalMs).toBe(30000);
 });
 it.each(['invalid',String(NOW-1),String(NOW+600000)])('refuses malformed/expired/overlong lease %s',async until=>{
  const h=harness();await h.health();const active=new h.Feed(h.ctx,{...h.env,HISTORY_CADENCE_TEST_UNTIL:until});
  expect((await h.health(active)).effectiveIntervalMs).toBe(30000);expect(h.calls).toEqual([]);
 });
 it('expires after three minutes even if no test attempt could run',async()=>{
  const h=harness();await h.health();const env={...h.env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+180000)};
  const active=new h.Feed(h.ctx,env);expect((await h.health(active)).effectiveIntervalMs).toBe(5000);
  h.clock(NOW+180000);const restarted=new h.Feed(h.ctx,env);
  expect((await h.health(restarted)).effectiveIntervalMs).toBe(30000);expect(h.calls).toEqual([]);
  const retry=new h.Feed(h.ctx,{...env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+360000)});
  expect((await h.health(retry)).effectiveIntervalMs).toBe(30000);
  expect((await h.health(retry)).cadenceTest.expiresAt).toBe(NOW+180000);
 });
});

it('a warm actor keeps constructor environment until replacement; adoption restores saved token/poll pace without another poller',async()=>{
 const h=harness();await h.health();await h.alarm();
 const before=await h.health();expect(before.effectiveIntervalMs).toBe(30000);
 h.clock(NOW+1000);
 const changed={...h.env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+181000)};
 // Control-plane settings do not mutate an existing actor's constructor Env.
 expect((await h.health()).cadenceTest).toBeUndefined();
 expect((await h.health()).effectiveIntervalMs).toBe(30000);
 // Models replacement only; hosted proof must establish actual platform adoption.
 const adopted=new h.Feed(h.ctx,changed);
 expect((await h.health(adopted)).effectiveIntervalMs).toBe(5000);
 h.clock(NOW+4999);await h.alarm(adopted);
 expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(1);
 h.clock(NOW+5000);await h.alarm(adopted);
 expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(2);
 expect(h.calls.filter(c=>c==='authenticateUser')).toHaveLength(1);
 expect((await h.health(adopted)).observations).toBeGreaterThanOrEqual(before.observations);
});

for(const upstreamCacheSaved of [false,true]) it(`replacement honors durable pace before/after upstream cache persistence (${upstreamCacheSaved})`,async()=>{
 const h=harness();await h.health();await h.alarm();
 const baselineCalls=h.calls.length;
 const saved=await h.ctx.storage.get<Record<string,unknown>>('state-v1');
 expect(saved).toBeDefined();
 const meta=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
 meta.lastAttemptAt=NOW+30000;h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify(meta));
 if(upstreamCacheSaved)await h.ctx.storage.put('state-v1',{...saved,pollAt:NOW+30000});
 h.clock(NOW+30001);
 const adopted=new h.Feed(h.ctx,{...h.env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+210000)});
 await adopted.fetch(new Request('https://test/v1/status'));
 expect(h.calls).toHaveLength(baselineCalls);
 expect((await h.health(adopted)).incompleteAttempt).toBe(true);
 h.clock(NOW+35000);await h.alarm(adopted);
 expect(h.calls.filter(c=>c==='authenticateUser')).toHaveLength(1);
 expect(h.calls.filter(c=>c==='getVehiclePositions')).toHaveLength(2);
 const latest=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt DESC LIMIT 1').get()!.body));
 expect(latest.quality.collectorInterruptions.details[0].attemptAt).toBe(NOW+30000);
 expect((await h.health(adopted)).pendingInterruptionCount).toBe(0);
});

it('reconstructs a persisted legacy cadence summary without NaN and marks pre-upgrade interruption coverage unknown',async()=>{
 const h=harness();await h.health();const env={...h.env,HISTORY_CADENCE_TEST_UNTIL:String(NOW+180000)};
 const first=new h.Feed(h.ctx,env);await h.health(first);await h.alarm(first);
 const meta=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
 delete meta.cadenceTest.summary.interruptedCollectorAttempts;delete meta.cadenceTest.summary.interruptionCoverage;
 meta.lastAttemptAt=NOW+5000;h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify(meta));
 h.clock(NOW+10000);const upgraded=new h.Feed(h.ctx,env);
 const before=await h.health(upgraded);
 expect(before.cadenceTest.summary).toMatchObject({interruptedCollectorAttempts:0,interruptionCoverage:'since-upgrade'});
 await h.alarm(upgraded);
 const after=await h.health(upgraded);
 expect(after.cadenceTest.summary).toMatchObject({interruptedCollectorAttempts:1,interruptionCoverage:'since-upgrade'});
 expect(Number.isFinite(after.cadenceTest.summary.interruptedCollectorAttempts)).toBe(true);
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt DESC LIMIT 1').get()!.body));
 expect(batch.quality.collectorInterruptions.details[0].attemptAt).toBe(NOW+5000);
});
