import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createEarlierDomain, type EarlierState } from '../../src/domain/earlierBuses';
import { CENSUS_WITH_GHOST_OMISSION, HistoryJournal, MAX_BATCH_BYTES, nextPollAt, PREDICTION_ROWS_WRITER, type HistoryStorage } from '../../worker/history-journal';
import { createNormalizer, type NormalizedFeed } from '../../worker/normalize';
import { readBatch } from '../../worker/transit-trouble-reducer';
import { liveDataset as ds, NOW, binaryFeed, vehicle } from '../helpers/liveBus';
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function harness(keepPredictions = false, data = ds, predictionRows = true) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const storage: HistoryStorage = {
    // Like Workers, the cursor executes eagerly even if its rows are ignored.
    sql: { get databaseSize() { return Number(db.prepare('PRAGMA page_count').get()!.page_count) * Number(db.prepare('PRAGMA page_size').get()!.page_size); }, exec(query, ...bindings) {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    } },
    transactionSync<T>(callback: () => T): T {
      db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  return { db, storage, journal: new HistoryJournal(storage, data, data.meta.feedVersion, keepPredictions, predictionRows) };
}
const feed = () => createNormalizer(ds)(binaryFeed([{ id: 'v', vehicle: vehicle() }]), 'vehicles', NOW);
const prediction = { stopIndex: 2, at: NOW + 60_000, observedAt: NOW, kind: 'arrival' as const };
const update = { tripInstanceId: 'T1@20261104', observedAt: NOW, cancelled: false, skippedStops: [1] };
const updatesFeed = (updates: NormalizedFeed['updates']): NormalizedFeed => ({
  feed: { state: 'ok', timestamp: NOW }, observations: [], updates,
});
describe('private SQLite history journal', () => {
  it('CR16-1 keeps GPS at the byte cap without a false omission marker', () => {
    const record = (input: ReturnType<typeof feed>) => {
      const h = harness();
      h.journal.setEnabled(true, NOW);
      h.journal.complete(h.journal.beginAttempt(NOW)!, input, NOW);
      return String(h.db.prepare('SELECT body FROM dale_history_batches').get()!.body);
    };
    const ordinary = JSON.parse(record(feed()));
    delete ordinary.quality.ghostFixesOmitted;
    const padded = feed();
    padded.presence![0]!.tripId += 'p'.repeat(MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(ordinary)));
    const body = record(padded), archived = JSON.parse(body);
    expect(archived.records).toHaveLength(1);
    expect(archived.omissionReason).toBeUndefined();
    expect(Buffer.byteLength(body)).toBe(MAX_BATCH_BYTES);
    expect(archived.quality).not.toHaveProperty('ghostFixesOmitted');
    expect(readBatch(archived, NOW)?.quality.ghostFixesOmitted).toBe(false);
    expect(readBatch({ ...archived, v: 1 }, NOW)?.quality).not.toHaveProperty('ghostFixesOmitted');
  });

  it('starts disabled, survives recreation and deduplicates repeated completed/alarm work', () => {
    const h = harness(); expect(h.journal.beginAttempt(NOW)).toBeUndefined();
    h.journal.setEnabled(true, NOW); const attempt = h.journal.beginAttempt(NOW)!;
    h.journal.complete(attempt, feed(), NOW); h.journal.complete(attempt, feed(), NOW);
    const resumed = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    expect(resumed.status(NOW)).toMatchObject({ enabled: true, observations: 1, batches: 1, reason: 'collecting' });
    const next = resumed.beginAttempt(NOW + 30_000)!; resumed.complete(next, feed(), NOW + 30_000);
    expect(resumed.status(NOW + 30_000)).toMatchObject({ observations: 1, batches: 2, duplicates: 1 });
    expect(resumed.status(NOW)).not.toHaveProperty('watermarks');
  });
  it('rolls back both bundle and dedupe checkpoint when SQLite persistence fails', () => {
    const h = harness(); h.journal.setEnabled(true, NOW); const attempt = h.journal.beginAttempt(NOW)!;
    h.db.exec("CREATE TRIGGER fail_meta BEFORE UPDATE ON dale_history_meta BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
    expect(() => h.journal.complete(attempt, feed(), NOW)).toThrow();
    expect(h.db.prepare('SELECT count(*) AS n FROM dale_history_batches').get()).toEqual({ n: 0 });
    h.db.exec('DROP TRIGGER fail_meta'); h.journal.complete(attempt, feed(), NOW);
    expect(h.journal.status(NOW).observations).toBe(1);
  });
  it('stops in-flight recording and retains existing evidence when disabled or the static version changes', () => {
    const h = harness(); h.journal.setEnabled(true, NOW); const attempt = h.journal.beginAttempt(NOW)!;
    h.journal.setEnabled(false, NOW + 1); h.journal.complete(attempt, feed(), NOW + 1);
    expect(h.journal.status(NOW).observations).toBe(0);
    h.journal.setEnabled(true, NOW + 30_000); h.journal.complete(h.journal.beginAttempt(NOW + 30_000)!, feed(), NOW + 30_000);
    const changed = structuredClone(ds); changed.meta.feedVersion = 'new-static-version';
    const next = new HistoryJournal(h.storage, changed, changed.meta.feedVersion);
    next.setEnabled(true, NOW + 30_000);
    expect(next.status(NOW + 30_000).batches).toBe(1);
    expect(h.db.prepare('SELECT feed_version FROM dale_history_batches').get()).toEqual({ feed_version: ds.meta.feedVersion });
    expect(h.db.prepare('SELECT count(*) AS n FROM dale_history_schedules WHERE part=-1').get()).toEqual({ n: 2 });
    const originalContext = h.db.prepare('SELECT body FROM dale_history_schedules WHERE feed_version=? AND part>=0 ORDER BY part').all(ds.meta.feedVersion)
      .map(row => String(row.body)).join('');
    expect(JSON.parse(originalContext)).toEqual(ds);
  });
  it('marks feed gaps and preserves older evidence indefinitely instead of deleting it after three days', () => {
    const h = harness(); h.journal.setEnabled(true, NOW); h.journal.complete(h.journal.beginAttempt(NOW)!, feed(), NOW);
    const later = NOW + 365 * 86400_000;
    const missing = { feed: { state: 'unavailable' as const }, observations: [], updates: [] };
    h.journal.complete(h.journal.beginAttempt(later)!, missing, later);
    expect(h.journal.status(later)).toMatchObject({ reason: 'feed-gap', gapSince: later, observations: 1, batches: 2,
      retention: 'indefinite-archive-before-hot-prune', oldestRetainedAt: NOW });
    const retained = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt DESC LIMIT 1').get()!.body));
    expect(retained).toMatchObject({ quality: { feedState: 'unavailable' }, records: [] });
  });
  it('pauses before the daily write reservation budget and resumes only after the UTC reset', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    h.db.prepare('UPDATE dale_history_budget SET reserved=?').run(1_000_000);
    expect(h.journal.beginAttempt(NOW)).toBeUndefined(); expect(h.journal.status(NOW).reason).toBe('quota-paused');
    const tomorrow = Date.parse('2026-11-05T00:00:00Z');
    expect(h.journal.beginAttempt(tomorrow)).toBe(tomorrow); expect(h.journal.status(tomorrow).reservedWrites).toBe(12);
  });
  it('leaves raw saving its lane before backlog catch-up runs (CodeRabbit, #324)', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    const intervals = Math.ceil((Date.parse(new Date(NOW).toISOString().slice(0, 10) + 'T00:00:00Z') + 86400_000 - NOW) / 30_000);
    const set = (left: number) => {
      h.db.prepare('UPDATE dale_history_budget SET day=?, reserved=?').run(new Date(NOW).toISOString().slice(0, 10), 1_000_000 - left);
    };
    // The whole pass (schedule context 8 + batch 8 + failure record 2) must fit above the reserve (CodeRabbit, #323).
    set(intervals * 30 + 16 + 18); expect(h.journal.canCatchUpArchive(NOW)).toBe(true);
    set(intervals * 30 + 16 + 17); expect(h.journal.canCatchUpArchive(NOW)).toBe(false);
    set(intervals * 30 + 16); expect(h.journal.canCatchUpArchive(NOW)).toBe(false);
    set(intervals * 24 + 16); expect(h.journal.canCatchUpArchive(NOW)).toBe(false);
  });
  it('fails closed on oversized evidence without advancing its dedupe checkpoint', () => {
    const h = harness(), many = feed(), original = many.observations[0]!;
    many.observations = Array.from({ length: Math.ceil(MAX_BATCH_BYTES / 250) }, (_, i) => ({ ...original, vehicleId: `bus-${i}` }));
    h.journal.setEnabled(true, NOW); h.journal.complete(h.journal.beginAttempt(NOW)!, many, NOW);
    expect(h.journal.status(NOW)).toMatchObject({ reason: 'payload-limit', observations: 0, batches: 1 });
    const state = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
    expect(state.watermarks).toEqual({});
  });
  it('keeps a storage-limit gap explicit instead of dropping old evidence to make a new sample fit', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    const state = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
    state.bytes = 399_999_999; h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify(state));
    h.journal.complete(h.journal.beginAttempt(NOW)!, feed(), NOW);
    expect(h.journal.status(NOW)).toMatchObject({ reason: 'storage-limit', observations: 0, batches: 0, bytes: 399_999_999 });
  });
  it('halts background work below the platform database limit and uses a slow capacity retry', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    const before = h.journal.status(NOW).reservedWrites;
    Object.defineProperty(h.storage.sql, 'databaseSize', { get: () => 2_000_000_000 });
    expect(h.journal.beginAttempt(NOW)).toBeUndefined();
    expect(h.journal.status(NOW)).toMatchObject({ reason: 'storage-limit', nextAttemptAt: NOW + 3600_000, reservedWrites: before });
  });
  it('archives cancellation/skip context separately and excludes prediction values', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    h.journal.complete(h.journal.beginAttempt(NOW)!, feed(), NOW, {
      feed: { state: 'ok', timestamp: NOW - 1000 }, observations: [],
      updates: [{ tripInstanceId: 'T1@20261104', observedAt: NOW - 1000, cancelled: true, skippedStops: [1],
        predictions: [{ stopIndex: 1, at: NOW + 60_000, observedAt: NOW - 1000, kind: 'arrival' }] }],
    });
    const body = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches').get()!.body));
    expect(body.tripChanges).toEqual([{ tripInstanceId: 'T1@20261104', observedAt: NOW - 1000, cancelled: true, skippedStops: [1] }]);
    expect(body.records).toHaveLength(1); expect(JSON.stringify(body)).not.toContain('predictions');
  });
  it('retains unchanged matched-bus presence without counting it as a second GPS observation', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    h.journal.complete(h.journal.beginAttempt(NOW)!, feed(), NOW);
    h.journal.complete(h.journal.beginAttempt(NOW + 30_000)!, feed(), NOW + 30_000);
    const second = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt DESC LIMIT 1').get()!.body));
    expect(second.records).toEqual([]);
    expect(second.census).toEqual([{ vehicleId: 'bus-A', tripId: 'T1', tripInstanceId: 'T1@20261104', routeId: '10', observedAt: NOW - 15_000, qualification: 'matched' }]);
    expect(second.quality.censusAvailable).toBe(true);
    expect(h.journal.status(NOW + 30_000).observations).toBe(1);
  });
  it('measures representative synthetic bundle growth and verifies a lossless gzip estimate', () => {
    const scenarios = [];
    for (const buses of [10, 50, 100]) {
      const h = harness(), sizing = structuredClone(ds), trip = sizing.trips.find(t => t.id === 'T1')!;
      sizing.meta.feedVersion = 'SYNTHETIC-SIZING';
      sizing.trips = Array.from({ length: buses }, (_, i) => ({ ...trip, id: `sizing-trip-${i}` }));
      const journal = new HistoryJournal(h.storage, sizing, sizing.meta.feedVersion), normalize = createNormalizer(sizing);
      journal.setEnabled(true, NOW); const initial = journal.status(NOW);
      for (let poll = 0; poll < 20; poll++) {
        const at = NOW + poll * 30_000;
        const packet = binaryFeed(Array.from({ length: buses }, (_, i) => ({ id: `sizing-${i}`, vehicle: vehicle({
          trip: { tripId: `sizing-trip-${i}`, startDate: '20261104', routeId: '10', directionId: 0 },
          vehicle: { id: `sizing-bus-${i}` }, timestamp: at / 1000 - 1,
          position: { latitude: 40.8 + i / 1000 + poll / 1_000_000, longitude: -74.04 - i / 1000 },
        }) })), { timestamp: at / 1000 - 1 });
        journal.complete(journal.beginAttempt(at)!, normalize(packet, 'vehicles', at), at);
      }
      let bytes = 0, gzipBytes = 0;
      for (const row of h.db.prepare('SELECT body FROM dale_history_batches').all()) {
        const text = String(row.body), gzip = gzipSync(text);
        expect(gunzipSync(gzip).toString()).toBe(text); bytes += Buffer.byteLength(text); gzipBytes += gzip.byteLength;
      }
      expect(journal.status(NOW + 600_000).observations).toBe(buses * 20);
      scenarios.push({ buses, polls: 20, pollSeconds: 30, payloadBytes: bytes, sqliteGrowthBytes: h.storage.sql.databaseSize - initial.databaseBytes,
        losslessGzipBytes: gzipBytes, rawBytesPerDayAtContinuousScenarioLoad: bytes / 20 * 2880,
        daysToPayloadCapAtScenarioLoad: (400_000_000 - initial.bytes) / (bytes / 20 * 2880) });
    }
    if (process.env.DALE_SIZING_FILE && !process.env.GITHUB_ACTIONS) writeFileSync(process.env.DALE_SIZING_FILE,
      JSON.stringify({ source: 'SYNTHETIC representative sizing using actual journal, SQLite and lossless gzip roundtrip. NOT agency cadence or live traffic.', scenarios }, null, 2) + '\n');
    expect(scenarios.every(s => s.losslessGzipBytes < s.payloadBytes && s.sqliteGrowthBytes > 0)).toBe(true);
  });
});

it('replacement retains an incomplete attempt, its spent reservation and prior originals before the next completion',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);
 h.journal.complete(h.journal.beginAttempt(NOW)!,feed(),NOW);
 const original=h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body;
 const interrupted=h.journal.beginAttempt(NOW+30000)!;
 const reserved=h.journal.status(NOW+30000).reservedWrites;
 const replacement=new HistoryJournal(h.storage,ds,ds.meta.feedVersion);
 expect(replacement.status(NOW+30001)).toMatchObject({enabled:true,lastAttemptAt:interrupted,completedAttempt:NOW,incompleteAttempt:true,reservedWrites:reserved});
 replacement.setCadenceTest(String(NOW+210000),NOW+30000);
 const next=replacement.beginAttempt(NOW+35000)!;
 expect(next).toBe(NOW+35000);
 expect(replacement.status(NOW+35000)).toMatchObject({incompleteAttempt:true,gapSince:interrupted});
 expect(replacement.status(NOW+35000).reservedWrites).toBeGreaterThan(reserved);
 expect(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body).toBe(original);
});

it('persists interrupted-attempt quality through capacity refusal and failed acknowledgment, clearing only after atomic batch insert',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);
 h.journal.complete(h.journal.beginAttempt(NOW)!,feed(),NOW);
 const original=h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body;
 h.journal.beginAttempt(NOW+30000);
 const size=Object.getOwnPropertyDescriptor(h.storage.sql,'databaseSize')!;
 Object.defineProperty(h.storage.sql,'databaseSize',{configurable:true,get:()=>2000000000});
 const restarted=new HistoryJournal(h.storage,ds,ds.meta.feedVersion);
 expect(restarted.beginAttempt(NOW+60000)).toBeUndefined();
 expect(restarted.status(NOW+60000)).toMatchObject({pendingInterruptionCount:1,incompleteAttempt:true});
 expect(restarted.beginAttempt(NOW+90000)).toBeUndefined();
 expect(restarted.status(NOW+90000).pendingInterruptionCount).toBe(1);
 Object.defineProperty(h.storage.sql,'databaseSize',size);
 const attempt=restarted.beginAttempt(NOW+120000)!;
 h.db.exec("CREATE TRIGGER fail_interruption_ack BEFORE UPDATE ON dale_history_meta BEGIN SELECT RAISE(ABORT,'synthetic failed ack'); END");
 expect(()=>restarted.complete(attempt,feed(),NOW+120000)).toThrow();
 expect(restarted.status(NOW+120000).pendingInterruptionCount).toBe(1);
 expect(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(attempt)).toBeUndefined();
 h.db.exec('DROP TRIGGER fail_interruption_ack');
 restarted.complete(attempt,feed(),NOW+120000);
 expect(restarted.status(NOW+120000).pendingInterruptionCount).toBe(0);
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(attempt)!.body));
 expect(batch.quality.collectorInterruptions).toMatchObject({kind:'interrupted-collector-attempt',details:[{attemptAt:NOW+30000,contextKey:ds.meta.feedVersion,contextUnknown:false}],omittedAttemptDetails:0});
 expect(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body).toBe(original);
 expect(JSON.stringify(restarted.status(NOW+120000))).not.toMatch(/pendingCollectorInterruptions|lastAttemptContextKey|lastRecordedInterruptionAt/);
});
it('bounds interruption details with explicit omitted-count/range and never invents legacy context',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);h.journal.setCadenceTest(String(NOW+180000),NOW);
 for(let i=0;i<=30;i++)h.journal.beginAttempt(NOW+i*5000);
 const state=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
 expect(state.pendingCollectorInterruptions.details).toHaveLength(16);
 expect(state.pendingCollectorInterruptions.omittedAttemptDetails).toBe(14);
 h.journal.complete(NOW+150000,feed(),NOW+150000);
 const body=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW+150000)!.body));
 expect(body.quality.collectorInterruptions).toMatchObject({omittedAttemptDetails:14,firstOmittedAttemptAt:NOW+80000,lastOmittedAttemptAt:NOW+145000});
 expect(h.journal.status(NOW+150000).pendingInterruptionCount).toBe(0);
 const legacy=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
 legacy.lastAttemptAt=NOW+155000;delete legacy.lastAttemptContextKey;
 h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify(legacy));
 h.journal.complete(h.journal.beginAttempt(NOW+160000)!,feed(),NOW+160000);
 const after=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW+160000)!.body));
 expect(after.quality.collectorInterruptions.details[0]).toMatchObject({attemptAt:NOW+155000,contextUnknown:true});
 expect(after.quality.collectorInterruptions.details[0]).not.toHaveProperty('contextKey');
});

it('attributes a last-window interrupted attempt to its original sample even when recovered after expiry, exactly once after ack',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);h.journal.setCadenceTest(String(NOW+180000),NOW);
 h.journal.complete(h.journal.beginAttempt(NOW)!,feed(),NOW);
 h.journal.beginAttempt(NOW+175000);
 const recovery=h.journal.beginAttempt(NOW+210000)!;
 h.db.exec("CREATE TRIGGER fail_window_ack BEFORE UPDATE ON dale_history_meta BEGIN SELECT RAISE(ABORT,'synthetic'); END");
 expect(()=>h.journal.complete(recovery,feed(),NOW+210000)).toThrow();
 expect(h.journal.status(NOW+210000).cadenceTest!.summary!.interruptedCollectorAttempts).toBe(0);
 h.db.exec('DROP TRIGGER fail_window_ack');
 h.journal.complete(recovery,feed(),NOW+210000);h.journal.complete(recovery,feed(),NOW+210000);
 expect(h.journal.status(NOW+210000).cadenceTest!.summary).toMatchObject({interruptedCollectorAttempts:1,interruptionCoverage:'complete'});
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(recovery)!.body));
 expect(batch.quality.collectorInterruptions.windowAttribution).toMatchObject({expiresAt:NOW+180000,count:1,unknownDetails:0});
});
it('does not attribute a pre-window normal interruption to a recovery poll inside the sample',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);h.journal.beginAttempt(NOW);
 h.journal.setCadenceTest(String(NOW+210000),NOW+30000);
 h.journal.complete(h.journal.beginAttempt(NOW+35000)!,feed(),NOW+35000);
 expect(h.journal.status(NOW+35000).cadenceTest!.summary).toMatchObject({interruptedCollectorAttempts:0,interruptionCoverage:'complete'});
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt DESC LIMIT 1').get()!.body));
 expect(batch.quality.collectorInterruptions.details[0].attemptAt).toBe(NOW);
});
it('retains exact original-window attribution when bounded details overflow across the window boundary',()=>{
 const h=harness();h.journal.setEnabled(true,NOW-600000);
 for(let i=0;i<=20;i++)h.journal.beginAttempt(NOW-600000+i*30000);
 h.journal.setCadenceTest(String(NOW+180001),NOW+1);
 h.journal.beginAttempt(NOW+5001);
 const recovery=h.journal.beginAttempt(NOW+10001)!;h.journal.complete(recovery,feed(),NOW+10001);
 expect(h.journal.status(NOW+10001).cadenceTest!.summary).toMatchObject({interruptedCollectorAttempts:1,interruptionCoverage:'complete'});
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(recovery)!.body));
 expect(batch.quality.collectorInterruptions.details).toHaveLength(16);
 expect(batch.quality.collectorInterruptions.omittedAttemptDetails).toBe(6);
 expect(batch.quality.collectorInterruptions.windowAttribution).toMatchObject({count:1,unknownDetails:0});
});

it('marks legacy overflow attribution unknown instead of claiming a complete zero',()=>{
 const h=harness();h.journal.setEnabled(true,NOW);h.journal.setCadenceTest(String(NOW+180000),NOW);
 const meta=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
 meta.pendingCollectorInterruptions={details:[],omittedAttemptDetails:10,firstOmittedAttemptAt:NOW-30000,lastOmittedAttemptAt:NOW+5000};
 h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify(meta));
 const attempt=h.journal.beginAttempt(NOW+10000)!;h.journal.complete(attempt,feed(),NOW+10000);
 expect(h.journal.status(NOW+10000).cadenceTest!.summary).toMatchObject({interruptedCollectorAttempts:0,interruptionCoverage:'since-upgrade'});
 const batch=JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(attempt)!.body));
 expect(batch.quality.collectorInterruptions.windowAttribution).toMatchObject({count:0,unknownDetails:10});
});

it('keeps predictions that only fit as rows and folds them identically to the old format', () => {
  const template = ds.trips.find(trip => trip.id === 'T1')!;
  const trips = Array.from({ length: 150 }, (_, i) => ({ ...template, id: `synthetic-trip-${i}` }));
  const data = { ...ds, trips: [...ds.trips, ...trips] };
  const { db, journal } = harness(true, data);
  const updates = trips.map(trip => ({ ...update, tripInstanceId: `${trip.id}@20261104`,
    predictions: Array.from({ length: 64 }, (_, i) => ({ ...prediction, at: NOW + i * 1000 })) }));
  journal.setEnabled(true, NOW);
  journal.complete(journal.beginAttempt(NOW)!, feed(), NOW, updatesFeed(updates));
  const row = db.prepare('SELECT body,bytes FROM dale_history_batches').get()!;
  const body = JSON.parse(String(row.body));
  const legacy = { ...body, tripChanges: updates };
  expect(Buffer.byteLength(JSON.stringify(legacy))).toBeGreaterThan(MAX_BATCH_BYTES);
  expect(row.bytes).toBe(Buffer.byteLength(String(row.body)));
  expect(row.bytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  expect(body.omissionReason).toBeUndefined();
  expect(body.records).toHaveLength(1);
  const expectedRows = updates[0]!.predictions.map((_, i) => [2, i, 0]);
  expect(body.tripChanges).toEqual(updates.map(({ predictions: _predictions, ...change }) => ({ ...change, predictionRows: expectedRows })));
  const domain = createEarlierDomain(data);
  const fresh = (): EarlierState => ({ v: 1, context: 'ctx', checkpoint: 0, coverageStart: 0, through: NOW, gap: false, trips: {} });
  const compactState = fresh(), legacyState = fresh();
  domain.fold(compactState, body, NOW);
  domain.fold(legacyState, legacy, NOW);
  expect(legacyState.trips[updates[0]!.tripInstanceId]?.predictions).toEqual({ '2:arrival': { ...prediction, at: NOW } });
  expect(compactState.trips).toEqual(legacyState.trips);
  expect(journal.status(NOW)).toMatchObject({ observations: 1, reason: 'collecting' });
  journal.complete(journal.beginAttempt(NOW + 30000)!, feed(), NOW + 30000);
  expect(journal.status(NOW + 30000)).toMatchObject({ observations: 1, duplicates: 1 });
});

it('uses whole-second rows per trip and preserves all objects for a trip with an incompatible prediction', () => {
  const { db, journal } = harness(true);
  const negative = { ...prediction, at: NOW - 30_000, kind: 'departure' as const };
  const incompatible = [
    { ...prediction, at: NOW + 1 },
    { ...prediction, observedAt: NOW - 1000 },
    { ...prediction, kind: 'unknown' as typeof prediction.kind },
    { ...prediction, at: 9_007_199_254_750_000 },
  ];
  const legacy = incompatible.map((p, i) => ({ ...update, tripInstanceId: `synthetic-legacy-${i}@20261104`, predictions: [prediction, p] }));
  const empty = { ...update, tripInstanceId: 'synthetic-empty@20261104' };
  journal.setEnabled(true, NOW);
  journal.complete(journal.beginAttempt(NOW)!, feed(), NOW, updatesFeed([
    { ...update, predictions: [negative] }, ...legacy, { ...empty, predictions: [] },
  ]));
  const body = JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches').get()!.body));
  // A trip with no predictions carries no empty list (Codex round 2: empty lists must never cost GPS records).
  expect(body.tripChanges).toEqual([{ ...update, predictionRows: [[2, -30, 1]] }, ...legacy, empty]);
  const state: EarlierState = { v: 1, context: 'ctx', checkpoint: 0, coverageStart: 0, through: NOW, gap: false, trips: {} };
  createEarlierDomain(ds).fold(state, body, NOW);
  expect(state.trips[update.tripInstanceId]?.predictions).toEqual({ '2:departure': negative });
});

it('never drops ghost conflicts to make room for prediction rows (Codex round 8)', () => {
  const poll = feed();
  const point = { ...poll.observations[0]!, vehicleId: 'synthetic-conflict' };
  poll.observations.push(point, { ...point, lat: 0 });
  const predictions = Array.from({ length: 40 }, (_, i) => ({ ...prediction, at: NOW + 60_000 + i * 1000 }));
  const record = () => {
    const { db, journal } = harness(true);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions }]));
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const roomy = JSON.parse(record());
  const { ghostConflicts, ...withoutConflicts } = roomy;
  expect(ghostConflicts).toEqual([[point.vehicleId, point.observedAt]]);
  delete withoutConflicts.quality.diagnostics; delete withoutConflicts.quality.duplicates; delete withoutConflicts.quality.rejected;
  // The rows outweigh the reserved marker room plus the counts and conflicts, so the evidence alone fits with all of them.
  const rows = Buffer.byteLength(JSON.stringify(roomy)) - Buffer.byteLength(JSON.stringify({ ...roomy, tripChanges: [update] }));
  const extras = Buffer.byteLength(JSON.stringify(roomy)) - Buffer.byteLength(JSON.stringify(withoutConflicts));
  expect(rows).toBeGreaterThan(extras + Buffer.byteLength(',"omissionReason":"predictions-payload-limit"'));
  poll.presence![0]!.tripId += 'p'.repeat(MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(withoutConflicts)));
  const text = record(), body = JSON.parse(text);
  // Only dropping the conflicts would fit the rows; the conflicts stay and the rows give way to the marker.
  expect(body.ghostConflicts).toEqual(ghostConflicts);
  expect(body.omissionReason).toBe('predictions-payload-limit');
  expect(body.tripChanges).toHaveLength(roomy.tripChanges.length);
  expect(body.tripChanges).not.toEqual(roomy.tripChanges);
  expect(body.records).toHaveLength(roomy.records.length);
});

it.each(['predictions', 'unmatched coordinates', 'GPS records'] as const)('makes room through %s in order', fallback => {
  const poll = feed();
  const point = { ...poll.observations[0]!, vehicleId: 'synthetic-conflict' };
  poll.observations.push(point, { ...point, lat: 0 });
  const unmatched = { vehicleId: 'synthetic-unmatched', tripId: 'synthetic', observedAt: NOW, qualification: 'unmatched' as const };
  const firstUnmatched = poll.presence!.length;
  const unmatchedBuses = Array.from({ length: 4 }, (_, i) => ({ ...unmatched, vehicleId: `${unmatched.vehicleId}-${i}` }));
  poll.presence!.push(...unmatchedBuses);
  const record = (enabled: boolean, updates?: NormalizedFeed) => {
    const { db, journal } = harness(enabled);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updates);
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const updates = updatesFeed([{ ...update, predictions: Array.from({ length: Math.ceil(MAX_BATCH_BYTES / 8) }, () => prediction) },
    { ...update, tripInstanceId: 'synthetic-legacy@20261104', predictions: [{ ...prediction, at: NOW + 1 }] }]);
  const expectedChanges = updates.updates.map(({ predictions: _predictions, ...change }) => change);
  const expected = { ...JSON.parse(record(false, updates)), omissionReason: 'predictions-payload-limit' };
  // Predictions that cannot fit cost nothing else; trimming evidence starts with the optional counts (Codex rounds 2, 3 and 6).
  if (fallback !== 'predictions') {
    delete expected.quality.diagnostics; delete expected.quality.duplicates; delete expected.quality.rejected;
    expected.quality.ghostFixesOmitted = true;
    if (fallback === 'GPS records') {
      expected.omissionReason = 'payload-limit';
      expected.records = [];
    }
    const padded = unmatchedBuses[0]!;
    padded.tripId += 'p'.repeat(MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(expected)) - 8);
    expected.census[firstUnmatched].tripId = padded.tripId;
  }
  const withFixes = unmatchedBuses.map(bus => ({ ...bus, lat: 12.3456789, lon: -12.3456789 }));
  poll.presence!.splice(firstUnmatched, withFixes.length, ...withFixes);
  if (fallback === 'predictions') expected.census.splice(firstUnmatched, withFixes.length, ...withFixes);
  const text = record(true, updates);
  const body = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  expect(body.tripChanges).toEqual(expectedChanges);
  expect(body.ghostConflicts).toEqual([[point.vehicleId, point.observedAt]]);
  expect(body).toEqual(expected);
});

it.each([319_999_999, 320_000_000, 320_000_001])('keeps all other batch evidence with %i journal bytes', bytes => {
  const { db, journal } = harness(true);
  journal.setEnabled(true, NOW);
  db.prepare("UPDATE dale_history_meta SET body=json_set(body, '$.bytes', ?)").run(bytes);
  const poll = feed();
  journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions: [prediction] }]));
  const body = JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches').get()!.body));
  const aboveGuard = bytes > 320_000_000;
  expect(body.omissionReason).toBe(aboveGuard ? 'predictions-payload-limit' : undefined);
  expect(body.tripChanges).toEqual([aboveGuard ? update : { ...update, predictionRows: [[2, 60, 0]] }]);
  expect(body.records).toEqual([expect.objectContaining({ observation: poll.observations[0] })]);
  expect(body.census).toEqual(poll.presence);
  expect(journal.status(NOW)).toMatchObject({ reason: 'collecting', batches: 1, observations: 1 });
});

it.each([[undefined, true], [14 * 60_000 + 59_999, true], [15 * 60_000, false], [60 * 60_000, false]] as const)(
  'with the oldest unarchived batch %s ms old, keeps predictions: %s', (lag, kept) => {
    const { db, journal } = harness(true);
    journal.setEnabled(true, NOW);
    if (lag !== undefined) db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)')
      .run(NOW - lag, NOW - lag, ds.meta.feedVersion, ds.meta.feedVersion, 2, '{}');
    const legacy = { ...update, tripInstanceId: 'synthetic-legacy@20261104', predictions: [{ ...prediction, at: NOW + 1 }] };
    const poll = feed();
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions: [prediction] }, legacy]));
    const body = JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body));
    expect(body.omissionReason).toBe(kept ? undefined : 'predictions-payload-limit');
    expect(body.tripChanges).toEqual(kept
      ? [{ ...update, predictionRows: [[2, 60, 0]] }, legacy]
      : [update, { ...update, tripInstanceId: legacy.tripInstanceId }]);
    expect(body.records).toEqual([expect.objectContaining({ observation: poll.observations[0] })]);
    expect(body.census).toEqual(poll.presence);
  });

it.each(['no trip updates', 'trip updates without predictions'] as const)('never marks predictions left out with %s', kind => {
  const { db, journal } = harness(true);
  journal.setEnabled(true, NOW);
  db.prepare("UPDATE dale_history_meta SET body=json_set(body, '$.bytes', ?)").run(320_000_001);
  db.prepare('INSERT INTO dale_history_batches(attempt,received_at,feed_version,context_key,bytes,body) VALUES(?,?,?,?,?,?)')
    .run(NOW - 3600_000, NOW - 3600_000, ds.meta.feedVersion, ds.meta.feedVersion, 2, '{}');
  journal.complete(journal.beginAttempt(NOW)!, feed(), NOW, kind === 'no trip updates' ? undefined : updatesFeed([{ ...update, predictions: [] }]));
  const body = JSON.parse(String(db.prepare('SELECT body FROM dale_history_batches WHERE attempt=?').get(NOW)!.body));
  expect(body).not.toHaveProperty('omissionReason');
  expect(body.tripChanges).toEqual(kind === 'no trip updates' ? [] : [update]);
});

it.each(['predictions fit once counts go', 'only the marker overflows'] as const)('keeps GPS records and coordinates when %s (Codex rounds 2 and 3)', kind => {
  const predictions = Array.from({ length: 4 }, (_, i) => ({ ...prediction, at: NOW + 60_000 + i * 1000 }));
  const unmatched = { vehicleId: 'synthetic-unmatched', tripId: 'synthetic', observedAt: NOW, qualification: 'unmatched' as const, lat: 12.3456789, lon: -12.3456789 };
  const record = (keep: boolean, pad: number) => {
    const { db, journal } = harness(keep), poll = feed();
    poll.presence!.push({ ...unmatched });
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions }]));
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const marker = Buffer.byteLength(',"omissionReason":"predictions-payload-limit"');
  const roomy = JSON.parse(record(true, 0)), compact = structuredClone(roomy);
  delete compact.quality.diagnostics; delete compact.quality.duplicates; delete compact.quality.rejected;
  const compactBytes = Buffer.byteLength(JSON.stringify(compact)), rows = compactBytes - Buffer.byteLength(JSON.stringify({ ...compact, tripChanges: [update] }));
  expect(rows).toBeGreaterThan(marker);
  // Exactly at the cap with rows and compact counts, or one byte over it.
  const pad = MAX_BATCH_BYTES - compactBytes + (kind === 'only the marker overflows' ? 1 : 0);
  const text = record(true, pad), body = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  expect(body.records).toHaveLength(1);
  expect(body.quality).not.toHaveProperty('diagnostics');
  expect(body.quality).not.toHaveProperty('ghostFixesOmitted');
  expect(body.census.at(-1)).toEqual(unmatched);
  if (kind === 'predictions fit once counts go') {
    expect(body).not.toHaveProperty('omissionReason');
    expect(body.tripChanges).toEqual(compact.tripChanges);
  } else {
    expect(body.omissionReason).toBe('predictions-payload-limit');
    expect(body.tripChanges).toEqual([update]);
  }
});

it.each([1, 200])('with prediction saving on, keeps the same evidence with or without %i predictions near both caps (Codex rounds 4, 6 and 7)', count => {
  const predictions = Array.from({ length: count }, (_, i) => ({ ...prediction, at: NOW + 60_000 + i * 1000 }));
  const unmatched = { vehicleId: 'synthetic-unmatched', tripId: 'synthetic', observedAt: NOW, qualification: 'unmatched' as const, lat: 12.3456789, lon: -12.3456789 };
  const record = (withPredictions: boolean, pad: number, journalBytes?: number) => {
    const { db, journal } = harness(true), poll = feed();
    poll.presence!.push({ ...unmatched });
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    if (journalBytes !== undefined) db.prepare("UPDATE dale_history_meta SET body=json_set(body, '$.bytes', ?)").run(journalBytes);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions: withPredictions ? predictions : [] }]));
    const row = db.prepare('SELECT body FROM dale_history_batches').get();
    return { text: row ? String(row.body) : undefined, reason: journal.status(NOW).reason };
  };
  const same = (pad: number, journalBytes?: number) => {
    const plain = record(false, pad, journalBytes), rich = record(true, pad, journalBytes);
    expect(rich.reason).toBe(plain.reason);
    expect(rich.text === undefined).toBe(plain.text === undefined);
    if (!plain.text || !rich.text) return;
    const a = JSON.parse(plain.text), b = JSON.parse(rich.text);
    expect(Buffer.byteLength(rich.text)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(b.records).toEqual(a.records);
    expect(b.census).toEqual(a.census);
    expect([b.quality.ghostFixesOmitted, b.quality.censusAvailable]).toEqual([a.quality.ghostFixesOmitted, a.quality.censusAvailable]);
    // Left-out predictions are always marked, unless the whole batch already is.
    if (a.omissionReason === 'payload-limit') expect(b.omissionReason).toBe('payload-limit');
    else expect(b.omissionReason === 'predictions-payload-limit' || b.tripChanges.some((c: { predictionRows?: unknown }) => c.predictionRows)).toBe(true);
  };
  const base = Buffer.byteLength(record(false, 0).text!);
  // Batch cap: from 120 bytes under to 10 over, byte by byte across the reserved room.
  for (let d = -120; d <= 10; d += count === 1 ? 1 : 5) same(MAX_BATCH_BYTES - base + d);
  // Journal end: Codex round 7's case, the evidence exactly filling what is left, and the bytes around it.
  const compact = JSON.parse(record(false, 0).text!);
  delete compact.quality.diagnostics; delete compact.quality.duplicates; delete compact.quality.rejected;
  for (const size of [base, Buffer.byteLength(JSON.stringify(compact))]) for (let d = -60; d <= 10; d += 5) same(0, 400_000_000 - size + d);
});

it('leaves a cheap prediction row out before giving up the census and trip changes (Codex round 5)', () => {
  const record = (pad: number) => {
    const { db, journal } = harness(true), poll = feed();
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions: [prediction] }]));
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const compact = JSON.parse(record(0));
  delete compact.quality.diagnostics; delete compact.quality.duplicates; delete compact.quality.rejected;
  expect(compact.records).toHaveLength(1);
  expect(compact.census.every((p: { qualification: string }) => p.qualification !== 'unmatched')).toBe(true);
  const rows = Buffer.byteLength(JSON.stringify(compact)) - Buffer.byteLength(JSON.stringify({ ...compact, tripChanges: [update] }));
  const marker = Buffer.byteLength(',"omissionReason":"predictions-payload-limit"');
  expect(rows).toBeLessThan(marker);
  // Codex's case: without GPS records and without the row the batch is 10 bytes under the cap; with the row, over it.
  const bare = Buffer.byteLength(JSON.stringify({ ...compact, tripChanges: [update], records: [], omissionReason: 'payload-limit' }));
  const text = record(MAX_BATCH_BYTES - 10 - bare), body = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBe(MAX_BATCH_BYTES - 10);
  expect(body.omissionReason).toBe('payload-limit');
  expect(body.records).toEqual([]);
  expect(body.tripChanges).toEqual([update]);
  expect(body.census).toHaveLength(compact.census.length);
  expect(body.quality.censusAvailable).not.toBe(false);
});

it('drops counts before GPS to make room for the prediction marker (Codex round 6)', () => {
  const predictions = Array.from({ length: 200 }, (_, i) => ({ ...prediction, at: NOW + 60_000 + i * 1000 }));
  const record = (pad: number) => {
    const { db, journal } = harness(true), poll = feed();
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, updatesFeed([{ ...update, predictions }]));
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const roomy = JSON.parse(record(0));
  const evidence = Buffer.byteLength(JSON.stringify({ ...roomy, tripChanges: [update] }));
  const marker = Buffer.byteLength(',"omissionReason":"predictions-payload-limit"');
  // With its counts, the evidence fits 10 bytes under the cap, but not with the marker; the rows cost more than the marker.
  const text = record(MAX_BATCH_BYTES - 10 - evidence), body = JSON.parse(text);
  const counts = Buffer.byteLength(JSON.stringify(roomy.quality)) - Buffer.byteLength(JSON.stringify({ ...roomy.quality, diagnostics: undefined, duplicates: undefined, rejected: undefined }));
  expect(marker).toBeGreaterThan(10);
  expect(Buffer.byteLength(JSON.stringify(roomy)) - Buffer.byteLength(JSON.stringify({ ...roomy, tripChanges: [update] }))).toBeGreaterThan(counts);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  expect(body.omissionReason).toBe('predictions-payload-limit');
  expect(body.tripChanges).toEqual([update]);
  expect(body.records).toHaveLength(1);
  expect(body.census).toHaveLength(roomy.census.length);
  expect(body.quality).not.toHaveProperty('diagnostics');
});

it('drops optional counts rather than refusing a save the journal has room for without them (Codex round 3)', () => {
  const record = (journalBytes: number) => {
    const { db, journal } = harness(true);
    journal.setEnabled(true, NOW);
    db.prepare("UPDATE dale_history_meta SET body=json_set(body, '$.bytes', ?)").run(journalBytes);
    journal.complete(journal.beginAttempt(NOW)!, feed(), NOW, updatesFeed([{ ...update, predictions: [prediction] }]));
    const row = db.prepare('SELECT body FROM dale_history_batches').get();
    return { body: row ? String(row.body) : undefined, status: journal.status(NOW) };
  };
  const roomy = JSON.parse(record(399_000_000).body!), compact = structuredClone(roomy);
  expect(roomy.omissionReason).toBe('predictions-payload-limit');
  delete compact.quality.diagnostics; delete compact.quality.duplicates; delete compact.quality.rejected;
  const room = Buffer.byteLength(JSON.stringify(compact));
  expect(Buffer.byteLength(JSON.stringify(roomy))).toBeGreaterThan(room);
  const tight = record(400_000_000 - room);
  expect(tight.status.reason).not.toBe('storage-limit');
  expect(JSON.parse(tight.body!)).toEqual(compact);
  expect(record(400_000_000 - room + 1).status.reason).toBe('storage-limit');
});

it.each(['rows', 'objects'] as const)('never lets trips without predictions cost GPS records with the %s writer', mode => {
  const cancels = updatesFeed(Array.from({ length: 12 }, (_, i) => ({ ...update, tripInstanceId: `synthetic-cancel-${i}@20261104`, cancelled: true, predictions: [] })));
  const record = (keep: boolean, pad: number) => {
    const h = harness(), journal = keep ? new HistoryJournal(h.storage, ds, ds.meta.feedVersion, true, mode === 'rows') : h.journal, poll = feed();
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW, cancels);
    return String(h.db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const pad = MAX_BATCH_BYTES - Buffer.byteLength(record(false, 0));
  const without = record(false, pad), saved = JSON.parse(record(true, pad));
  expect(Buffer.byteLength(without)).toBe(MAX_BATCH_BYTES);
  expect(JSON.parse(without).records).toHaveLength(1);
  // Prediction saving keeps room for its marker in every batch, so only the optional counts give way here.
  const { diagnostics: _d, duplicates: _u, rejected: _r, ...required } = JSON.parse(without).quality;
  expect(saved).toEqual({ ...JSON.parse(without), quality: required });
});

it('keeps the ghost conflict list when dropping optional counts makes room (Codex round 2)', () => {
  const record = (pad: number) => {
    const { db, journal } = harness(), poll = feed();
    const point = { ...poll.observations[0]!, vehicleId: 'synthetic-conflict' };
    poll.observations.push(point, { ...point, lat: 0 });
    poll.diagnostics = { entities: 123_456_789, knownTrips: 123_456_789, corridorRoutes: 123_456_789, missingServiceDates: 123_456_789, missingObservationTimes: 123_456_789 };
    poll.presence![0]!.tripId += 'p'.repeat(pad);
    journal.setEnabled(true, NOW);
    journal.complete(journal.beginAttempt(NOW)!, poll, NOW);
    return String(db.prepare('SELECT body FROM dale_history_batches').get()!.body);
  };
  const roomy = JSON.parse(record(0)), compact = structuredClone(roomy);
  expect(roomy.ghostConflicts).toHaveLength(1);
  delete compact.quality.diagnostics; delete compact.quality.duplicates; delete compact.quality.rejected;
  const freed = Buffer.byteLength(JSON.stringify(roomy)) - Buffer.byteLength(JSON.stringify(compact));
  expect(freed).toBeGreaterThan(Buffer.byteLength(JSON.stringify({ ghostConflicts: roomy.ghostConflicts })));
  const pad = MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(compact));
  compact.census[0].tripId += 'p'.repeat(pad);
  const text = record(pad);
  expect(Buffer.byteLength(text)).toBe(MAX_BATCH_BYTES);
  expect(JSON.parse(text)).toEqual(compact);
});

it.each([['compact rows by default (second deploy of plan #523)', undefined], ['the old objects with the rows writer off', false]] as const)('writes predictions as %s, and Earlier buses reads them the same', (_name, rows) => {
  expect(PREDICTION_ROWS_WRITER).toBe(true);
  const h = harness(), journal = new HistoryJournal(h.storage, ds, ds.meta.feedVersion, true, rows);
  journal.setEnabled(true, NOW);
  journal.complete(journal.beginAttempt(NOW)!, feed(), NOW, updatesFeed([{ ...update, predictions: [prediction] }]));
  const body = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_batches').get()!.body));
  expect(body.tripChanges).toEqual([rows === false ? { ...update, predictions: [prediction] }
    : { ...update, predictionRows: [[prediction.stopIndex, (prediction.at - update.observedAt) / 1000, 0]] }]);
  const state: EarlierState = { v: 1, context: 'ctx', checkpoint: 0, coverageStart: 0, through: NOW, gap: false, trips: {} };
  createEarlierDomain(ds).fold(state, body, NOW);
  expect(state.trips[update.tripInstanceId]?.predictions).toEqual({ '2:arrival': prediction });
});

it('still applies the payload fallback when GPS cannot fit without optional predictions', () => {
  const h = harness(), journal = new HistoryJournal(h.storage, ds, ds.meta.feedVersion, true), many = feed();
  many.observations = Array.from({ length: Math.ceil(MAX_BATCH_BYTES / 250) }, (_, i) => ({ ...many.observations[0]!, vehicleId: `synthetic-${i}` }));
  journal.setEnabled(true, NOW);
  expect(journal.limits(NOW)).toEqual({});
  journal.complete(journal.beginAttempt(NOW)!, many, NOW);
  journal.complete(NOW, many, NOW);
  const row = h.db.prepare('SELECT body,bytes FROM dale_history_batches').get()!;
  expect(JSON.parse(String(row.body))).toMatchObject({ records: [], omissionReason: 'payload-limit' });
  expect(row.bytes).toBeLessThanOrEqual(MAX_BATCH_BYTES);
  expect(journal.status(NOW)).toMatchObject({ observations: 0, reason: 'payload-limit' });
  const restarted = new HistoryJournal(h.storage, ds, ds.meta.feedVersion, true);
  expect(restarted.limits(NOW + 24 * 3_600_000)).toEqual({
    droppedBatches: { count: 1, lastAt: NOW }, lastLimit: { job: 'bus-history', reason: 'payload-limit', at: NOW },
  });
});

it('carries the legacy reservation into the small budget row without rewriting journal metadata for optional reservations', () => {
  const h = harness();
  h.journal.setEnabled(true, NOW);
  h.db.exec('DELETE FROM dale_history_budget');
  const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
  meta.reservedWrites = 41_000;
  const original = JSON.stringify(meta);
  h.db.prepare('UPDATE dale_history_meta SET body=?').run(original);
  const sql: string[] = [], exec = h.storage.sql.exec;
  h.storage.sql.exec = (query, ...args) => { sql.push(query); return exec(query, ...args); };
  expect(h.journal.reserveRawWrites(3, NOW)).toBe(true);
  expect(h.journal.reserveSpareWrites(2, NOW)).toBe(true);
  expect(h.journal.reserveStorageWrites(8, NOW)).toBe(true);
  expect(sql.filter(query => query.includes('dale_history_meta'))).toEqual(['SELECT body FROM dale_history_meta WHERE id=1']);
  expect(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body).toBe(original);
  const replacement = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
  expect(replacement.status(NOW).reservedWrites).toBe(41_013);
  const attempt = replacement.beginAttempt(NOW)!;
  replacement.complete(attempt, feed(), NOW);
  expect(replacement.status(NOW)).toMatchObject({ reservedWrites: 41_025, observations: 1, batches: 1 });
});

describe('budget row after a rollback to an older Worker and a redeploy (Neon, #437)', () => {
  const today = new Date(NOW).toISOString().slice(0, 10);
  // An older Worker knows only the meta record: simulate what it wrote while the new row sat untouched.
  const olderWorkerWrites = (h: ReturnType<typeof harness>, change: Record<string, unknown>) => {
    const meta = JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
    h.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify({ ...meta, ...change }));
  };
  const row = (h: ReturnType<typeof harness>) => h.db.prepare('SELECT enabled, day, reserved FROM dale_history_budget').get();

  it('keeps the larger count on the same day', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    expect(h.journal.reserveStorageWrites(100, NOW)).toBe(true);
    const before = Number(row(h)!.reserved);
    olderWorkerWrites(h, { reservedWrites: before + 5_000 });
    const redeployed = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    expect(row(h)).toMatchObject({ day: today, reserved: before + 5_000 });
    expect(redeployed.storageWritesRemaining(NOW)).toBe(1_000_000 - before - 5_000);
  });

  it('honors a stop made by the older Worker', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    olderWorkerWrites(h, { enabled: false });
    const redeployed = new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    expect(row(h)).toMatchObject({ enabled: 0 });
    expect(redeployed.reserveStorageWrites(1, NOW)).toBe(false);
  });

  it('takes a newer day from meta and keeps the row when meta is older', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    h.journal.reserveStorageWrites(10, NOW);
    olderWorkerWrites(h, { budgetDay: '2099-01-01', reservedWrites: 7 });
    new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    expect(row(h)).toMatchObject({ day: '2099-01-01', reserved: 7 });
    olderWorkerWrites(h, { budgetDay: '2000-01-01', reservedWrites: 999_999 });
    new HistoryJournal(h.storage, ds, ds.meta.feedVersion);
    expect(row(h)).toMatchObject({ day: '2099-01-01', reserved: 7 });
  });
});

describe('D106 shared database room', () => {
  it('keeps every side store under one 1.8 GB headroom below the 2 GB journal guard', async () => {
    const { DATABASE_HEADROOM_BYTES, MAX_CONFIDENCE_BYTES } = await import('../../worker/arrival-confidence');
    const { TROUBLE_LIMITS } = await import('../../worker/transit-trouble');
    expect(MAX_CONFIDENCE_BYTES).toBe(900_000_000);
    expect(DATABASE_HEADROOM_BYTES).toBe(1_800_000_000);
    expect(TROUBLE_LIMITS.database).toBe(DATABASE_HEADROOM_BYTES);
  });
  it('still collects above the old 500 MB guard and reports the 2 GB limit', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    Object.defineProperty(h.storage.sql, 'databaseSize', { configurable: true, get: () => 600_000_000 });
    expect(h.journal.beginAttempt(NOW)).toBeDefined();
    expect(h.journal.status(NOW)).toMatchObject({ databaseByteLimit: 2_000_000_000, databaseBytes: 600_000_000 });
  });
});

describe('polls on the half minute (G8)', () => {
  const DAY = 86_400_000, start = Date.parse('2026-11-05T00:00:00Z');
  /** One day of polls when each starts `late(i)` ms after it was due. */
  const day = (late: (i: number) => number) => {
    const polls: number[] = [];
    for (let due = start; due < start + DAY; due = nextPollAt(polls[polls.length - 1]!)) polls.push(due + late(polls.length));
    return polls;
  };
  const halfMinutes = (polls: number[]) => new Set(polls.map(at => Math.floor(at / 30_000)));

  it('keeps 2,880 polls a day when every one starts a little late', () => {
    expect(day(() => 720)).toHaveLength(2880);
    expect(day(i => (i * 7919) % 5000)).toHaveLength(2880);
  });
  it('never polls twice in one half minute, and never leaves more than 40 seconds plus the next late start', () => {
    for (const worst of [9_000, 19_000, 29_000, 58_000]) {
      const polls = day(i => (i * 7919) % worst), gaps = polls.slice(1).map((at, i) => at - polls[i]!);
      expect(halfMinutes(polls).size).toBe(polls.length);
      expect(polls.length).toBeLessThanOrEqual(2880);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10_000);
      expect(Math.max(...gaps)).toBeLessThan(40_000 + worst);
    }
  });
  it('waits 10 to 40 seconds after any start, always for a half minute', () => {
    for (let late = 0; late < 30_000; late += 250) {
      const next = nextPollAt(start + late);
      expect(next % 30_000).toBe(0);
      expect(next - start - late).toBeGreaterThanOrEqual(10_000);
      expect(next - start - late).toBeLessThan(40_000);
    }
  });
  it('the five-second cadence test still counts from its last start', () => {
    expect(nextPollAt(start + 1234, 5000)).toBe(start + 6234);
  });
  it('the journal opens and reports the next attempt on the half minute', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    const late = NOW + 900;
    h.journal.complete(h.journal.beginAttempt(late)!, feed(), late);
    expect(h.journal.status(late).nextAttemptAt).toBe(NOW + 30_000);
    expect(h.journal.beginAttempt(NOW + 29_999)).toBeUndefined();
    expect(h.journal.beginAttempt(NOW + 30_000)).toBe(NOW + 30_000);
  });
});

describe('second-feed positions beside the records', () => {
  const standIn = (observedAt: number, vehicleId = 'bus-Z') => ({ tripInstanceId: 'T2@20261104', vehicleId, observedAt, lat: 40.9, lon: -74.05, via: 'busdv2' as const, load: 'full' as const });
  const saved = ({ via, tripInstanceId, vehicleId, observedAt, lat, lon }: ReturnType<typeof standIn>) => ({ tripInstanceId, vehicleId, observedAt, lat, lon, via });
  const bodies = (h: ReturnType<typeof harness>) => h.db.prepare('SELECT body FROM dale_history_batches ORDER BY attempt').all().map(row => JSON.parse(String(row.body)));
  const poll = (journal: HistoryJournal, now: number, standIns: ReturnType<typeof standIn>[], input = feed(), updates?: NormalizedFeed) =>
    journal.complete(journal.beginAttempt(now)!, input, now, updates, false, undefined, standIns);

  it('changes nothing else in the batch, and no other reader sees them', () => {
    const plain = harness(), h = harness();
    for (const x of [plain, h]) x.journal.setEnabled(true, NOW);
    poll(plain.journal, NOW, []); poll(h.journal, NOW, [standIn(NOW - 1000)]);
    const [without] = bodies(plain), [withField] = bodies(h), { standIns, ...rest } = withField;
    expect(standIns).toEqual([saved(standIn(NOW - 1000))]);
    expect(rest).toEqual(without);
    expect(readBatch(withField, NOW)).toEqual(readBatch(without, NOW));
    expect(h.journal.status(NOW)).toMatchObject({ observations: 1, reason: 'collecting' });
  });

  it('saves a position once, also after a restart, and none from the future', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    poll(h.journal, NOW, [standIn(NOW)]);
    const again = new HistoryJournal(h.storage, ds, ds.meta.feedVersion), next = NOW + 30_000;
    poll(again, next, [standIn(NOW), standIn(next, 'bus-Y'), standIn(next + 1, 'bus-X')]);
    poll(again, next + 30_000, [standIn(next, 'bus-Y')]);
    expect(bodies(h).map(b => b.standIns)).toEqual([[saved(standIn(NOW))], [saved(standIn(next, 'bus-Y'))], undefined]);
  });

  it('still saves a standing bus the main feed leaves out after a newer place of another bus was saved', () => {
    const h = harness(), next = NOW + 30_000; h.journal.setEnabled(true, NOW);
    poll(h.journal, NOW, [standIn(NOW)]);
    poll(h.journal, next, [standIn(NOW), standIn(NOW - 5000, 'bus-Y')]);
    // The same bus on another trip is a new place too.
    poll(h.journal, next + 30_000, [{ ...standIn(NOW), tripInstanceId: 'T1@20261104' }]);
    expect(bodies(h).map(b => b.standIns?.map((o: { vehicleId: string; tripInstanceId: string }) => [o.vehicleId, o.tripInstanceId])))
      .toEqual([[['bus-Z', 'T2@20261104']], [['bus-Y', 'T2@20261104']], [['bus-Z', 'T1@20261104']]]);
    // The marks name buses and trips, so the public status never carries them.
    expect(JSON.stringify(h.journal.status(next + 30_000))).not.toMatch(/standIn|bus-[YZ]|T[12]@/);
    // A poll that offers none, as when the main feed fails, forgets nothing; a mark goes once its place is too old to be offered.
    poll(h.journal, next + 60_000, []); poll(h.journal, NOW + 120_000, [standIn(NOW)]);
    expect(bodies(h).slice(3).map(b => b.standIns)).toEqual([undefined, undefined]);
    poll(h.journal, NOW + 150_000, []);
    expect(JSON.parse(String(h.db.prepare('SELECT body FROM dale_history_meta').get()!.body))).not.toHaveProperty('standInMarks');
  });

  it('leaves them out of a full batch, says so, and saves everything else', () => {
    const plain = harness(), h = harness(), input = feed();
    for (const x of [plain, h]) x.journal.setEnabled(true, NOW);
    poll(plain.journal, NOW, [], input);
    input.presence![0]!.tripId += 'p'.repeat(MAX_BATCH_BYTES - 60 - Buffer.byteLength(JSON.stringify(bodies(plain)[0])));
    poll(h.journal, NOW, [standIn(NOW)], input);
    const [batch] = bodies(h);
    expect(batch).toMatchObject({ standInsOmitted: true, records: [{}], census: [{}] });
    expect(batch.standIns).toBeUndefined();
    expect(h.journal.limits(NOW)).toEqual({ lastLimit: { job: 'bus-history', reason: 'payload-limit', at: NOW }, droppedBatches: undefined });
    // Not marked as saved: the same place still counts at the next poll with room.
    poll(h.journal, NOW + 30_000, [standIn(NOW)]);
    expect(bodies(h)[1].standIns).toHaveLength(1);
  });

  it('gives way to the optional predictions and to the journal\'s own limit, and never costs the batch', () => {
    const one = { ...prediction, at: NOW + 60_500 }, input = feed(), sized = harness(true), plain = harness(true), h = harness(true);
    for (const x of [sized, plain, h]) x.journal.setEnabled(true, NOW);
    poll(sized.journal, NOW, [], input, updatesFeed([{ ...update, predictions: [one] }]));
    const width = JSON.stringify(one).length + 1, room = MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(bodies(sized)[0]));
    const updates = updatesFeed([{ ...update, predictions: Array.from({ length: 1 + Math.floor(room / width) }, () => one) }]);
    poll(plain.journal, NOW, [], input, updates); poll(h.journal, NOW, [standIn(NOW)], input, updates);
    const { standInsOmitted: _mark, ...batch } = bodies(h)[0];
    expect(batch).toEqual(bodies(plain)[0]);
    expect(batch.omissionReason).toBeUndefined();
    // Full to the last bytes of the journal: the main feed's evidence is kept without the mark, and the poll is still good.
    const tight = harness(); tight.journal.setEnabled(true, NOW);
    const size = Buffer.byteLength(JSON.stringify((() => { const x = harness(); x.journal.setEnabled(true, NOW); poll(x.journal, NOW, []); return bodies(x)[0]; })()));
    const meta = JSON.parse(String(tight.db.prepare('SELECT body FROM dale_history_meta').get()!.body));
    tight.db.prepare('UPDATE dale_history_meta SET body=?').run(JSON.stringify({ ...meta, bytes: 400_000_000 - size - 5 }));
    poll(tight.journal, NOW, [standIn(NOW)]);
    expect(bodies(tight)[0]).toMatchObject({ records: [{}] });
    expect(bodies(tight)[0]).not.toHaveProperty('standInsOmitted');
    expect(tight.journal.status(NOW)).toMatchObject({ reason: 'collecting', batches: 1 });
    expect(tight.journal.limits(NOW).lastLimit).toMatchObject({ reason: 'payload-limit' });
  });

  it('never saves a position older than the main feed\'s last report of the same bus and trip (Neon #661)', () => {
    const h = harness(); h.journal.setEnabled(true, NOW);
    const input = feed(), { tripInstanceId, vehicleId, observedAt } = input.observations[0]!, same = (at: number) => ({ ...standIn(at, vehicleId), tripInstanceId });
    poll(h.journal, NOW, [], input);
    const empty = { ...input, observations: [], presence: [], feed: { ...input.feed, timestamp: NOW + 30_000 } };
    poll(h.journal, NOW + 30_000, [same(observedAt), same(observedAt - 1000)], empty);
    poll(h.journal, NOW + 60_000, [same(observedAt + 1000)], { ...empty, feed: { ...empty.feed, timestamp: NOW + 60_000 } });
    expect(bodies(h).map(b => b.standIns?.length)).toEqual([undefined, undefined, 1]);
  });
});
