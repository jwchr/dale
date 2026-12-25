import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createFeedClass, createRouter } from '../../worker/service';
import { binaryFeed, liveDataset as ds } from '../helpers/liveBus';

const START = Date.UTC(2026, 11, 24, 17), MINUTE = 60_000;
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function harness(collection = 'enabled', gates?: string) {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  const values = new Map<string, unknown>(), upstream: string[] = [], paths: string[] = [];
  let now = START, alarm: number | null = null, sets = 0, storageDown = false, held: Promise<void> | undefined;
  const check = () => { if (storageDown) throw new Error('synthetic storage outage'); };
  const storage = {
    sql: { get databaseSize() { return 64_000; }, exec(query: string, ...parameters: (string | number | null)[]) {
      const rows = db.prepare(query).all(...parameters);
      return { toArray: () => rows };
    } },
    transactionSync<T>(fn: () => T): T {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    get: async <T,>(key: string) => structuredClone(values.get(key)) as T | undefined,
    put: async (key: string, value: unknown) => { check(); values.set(key, structuredClone(value)); },
    getAlarm: async () => { check(); return alarm; },
    setAlarm: async (at: number) => { check(); sets++; alarm = at; },
    deleteAlarm: async () => { alarm = null; },
  };
  const net = (async (url: RequestInfo | URL) => {
    const method = new URL(String(url)).pathname.split('/').pop()!;
    upstream.push(method);
    if (held) await held;
    if (method === 'authenticateUser') return Response.json({ Authenticated: 'True', UserToken: 'synthetic-token' });
    return new Response(new Uint8Array(binaryFeed([], { timestamp: now / 1000 })).buffer);
  }) as typeof fetch;
  const bucket = { get: async () => null, put: async () => null };
  const Feed = createFeedClass(ds, net, () => now);
  let object: InstanceType<typeof Feed>;
  const env = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password', HISTORY_COLLECTION: collection, LIVE_GATES: gates, HISTORY_ARCHIVE: bucket,
    FEED: { idFromName: (name: string) => name, get: () => ({ fetch: (request: Request) => { paths.push(new URL(request.url).pathname + new URL(request.url).search); return object.fetch(request); } }) } };
  object = new Feed({ storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn() }, env as never);
  const router = createRouter(ds);
  return { env, router, upstream, paths, get object() { return object; }, get alarm() { return alarm; }, get sets() { return sets; }, get now() { return now; },
    /** Cloudflare clears the alarm before running it. */
    fire: () => { now = Math.max(now, alarm ?? now); alarm = null; return object.alarm(); },
    wait: (ms: number) => { now += ms; }, lose: () => { alarm = null; }, storage: (down: boolean) => { storageDown = down; },
    hold: (gate?: Promise<void>) => { held = gate; },
    wake: () => router.scheduled({}, env as never) };
}

describe('backup timer for the saving alarm', () => {
  it('is set to every five minutes in the deployed config', () => {
    expect(JSON.parse(readFileSync('worker/wrangler.jsonc', 'utf8')).triggers).toEqual({ crons: ['*/5 * * * *'] });
  });

  it('restarts saving after a storage outage that used up every retry', async () => {
    const h = harness(); await h.object.fetch(new Request('https://test/v1/collection'));
    await h.fire(); expect(h.alarm).not.toBeNull();
    h.wait(MINUTE); h.storage(true);
    await expect(h.fire()).rejects.toThrow('synthetic storage outage');
    // Cloudflare gave up on the alarm: nothing is scheduled any more.
    expect(h.alarm).toBeNull();
    h.wait(5 * MINUTE); await h.wake(); expect(h.alarm).toBeNull();
    h.storage(false); h.wait(5 * MINUTE);
    const polled = h.upstream.length;
    await h.wake();
    expect(h.alarm).toBeGreaterThan(h.now); expect(h.alarm! - h.now).toBeLessThanOrEqual(MINUTE);
    // The wake itself asks NJ Transit for nothing; the restarted alarm does, and then schedules its own next run.
    expect(h.upstream).toHaveLength(polled);
    await h.fire(); expect(h.upstream.length).toBeGreaterThan(polled); expect(h.alarm).toBeGreaterThan(h.now);
  });

  it('leaves a scheduled alarm alone', async () => {
    const h = harness(); await h.object.fetch(new Request('https://test/v1/collection'));
    await h.fire();
    h.wait(10 * MINUTE); const alarm = h.alarm, sets = h.sets;
    await h.wake();
    expect(h.alarm).toBe(alarm); expect(h.sets).toBe(sets);
  });

  it('leaves an alarm alone while it is running, when Cloudflare reports none', async () => {
    const h = harness(); await h.object.fetch(new Request('https://test/v1/collection'));
    let release!: () => void; h.hold(new Promise(resolve => { release = resolve; }));
    const running = h.fire(); await new Promise(resolve => setTimeout(resolve, 0));
    const sets = h.sets;
    h.wait(MINUTE); await h.wake();
    expect(h.alarm).toBeNull(); expect(h.sets).toBe(sets);
    release(); h.hold(); await running; expect(h.alarm).toBeGreaterThan(h.now);
  });

  it('starts nothing while collection is off', async () => {
    const h = harness('disabled'); await h.object.fetch(new Request('https://test/v1/collection'));
    h.wait(10 * MINUTE); await h.wake();
    expect(h.alarm).toBeNull(); expect(h.sets).toBe(0); expect(h.upstream).toEqual([]);
  });

  it('restores the live gates alarm while collection is off, and still asks NJ Transit for nothing', async () => {
    const h = harness('disabled', 'enabled'); await h.object.fetch(new Request('https://test/v1/collection'));
    h.wait(10 * MINUTE); h.lose(); await h.wake();
    expect(h.alarm).toBeGreaterThan(h.now); expect(h.upstream).toEqual([]);
  });

  it('uses an address that a feed object without the wake refuses, never one that starts a poll', async () => {
    // For five minutes after a deploy the old feed object answers the new timer. Any other Stats query stands in for it.
    const h = harness(); await h.object.fetch(new Request('https://test/v1/collection'));
    h.wait(10 * MINUTE); h.paths.length = 0; await h.wake();
    expect(h.paths).toEqual(['/v1/stats?wake=1']);
    const response = await h.object.fetch(new Request('https://internal/v1/stats?other=1'));
    expect(response.status).toBe(400); expect(h.upstream).toEqual([]);
  });

  it('never throws, and the public cannot reach the wake path', async () => {
    const h = harness(); await h.object.fetch(new Request('https://test/v1/collection'));
    await h.fire(); h.wait(10 * MINUTE); h.lose(); h.paths.length = 0;
    for (const method of ['GET', 'POST']) for (const path of ['/v1/stats?wake=1', '/v1/stats?wake=1&x=1', '//v1/stats?wake=1', '/v1/stats%3Fwake=1']) {
      const response = await h.router.fetch(new Request('https://test' + path, { method }), h.env as never);
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(h.paths).toEqual([]); expect(h.alarm).toBeNull();
    await expect(h.router.scheduled({}, { FEED: { idFromName: () => { throw new Error('synthetic'); }, get: () => { throw new Error('synthetic'); } } })).resolves.toBeUndefined();
    await h.wake(); expect(h.paths).toEqual(['/v1/stats?wake=1']); expect(h.alarm).toBeGreaterThan(h.now);
  });
});
