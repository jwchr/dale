import { afterEach, describe, expect, it, vi } from 'vitest';
import bindings from 'gtfs-realtime-bindings';
import { createNormalizer } from '../../worker/normalize';
import { createFeedClass, createRouter } from '../../worker/service';
import { njtRequest, authenticate } from '../../worker/njt-client';
import { departuresOn } from '../../src/domain/schedule';
import { liveApiUrl, parseLiveSnapshot, LIVE_SOURCE } from '../../src/domain/liveBus';
import { createBusSession, reduceBusSession } from '../../src/domain/busLock';
import { gpsLost } from '../../src/domain/alternatives';
import { liveDataset as ds, NOW, binaryFeed, descriptor, vehicle, update } from '../helpers/liveBus';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const normalize = createNormalizer(ds);
const gps = () => binaryFeed([{ id: 'v', vehicle: vehicle() }]);
const updates = () => binaryFeed([{ id: 'u', tripUpdate: update() }]);
const dep = () => departuresOn(ds, { stopId: '2', date: '20261104' }).find((d) => d.tripId === 'T1')!;
const request = (path = '/v1/live?trip=T1&date=20261104') => new Request('https://dale-live.test.workers.dev' + path);
const creds = { NJT_API_USERNAME: 'synthetic-user', NJT_API_PASSWORD: 'synthetic-password' };
function harness(positions = gps, beforeLogin = () => {}) {
  let now = NOW;
  const saved = new Map<string, unknown>(), calls: string[] = [];
  const storage = { get: async <T,>(key: string) => structuredClone(saved.get(key)) as T | undefined, put: async (key: string, v: unknown) => { saved.set(key, structuredClone(v)); } };
  const ctx = { storage, blockConcurrencyWhile: async <T,>(fn: () => Promise<T>) => fn() };
  const net = (async (url: RequestInfo | URL) => {
    calls.push(String(url));
    if (String(url).endsWith('authenticateUser')) {
      beforeLogin();
      return Response.json({ Authenticated: 'True', UserToken: 'private-synthetic-token' });
    }
    return new Response(new Uint8Array(String(url).endsWith('getVehiclePositions') ? positions() : updates()).buffer);
  }) as typeof fetch;
  const Feed = createFeedClass(ds, net, () => now);
  const env = { ...creds, FEED: { idFromName: (name: string) => name, get: () => object } };
  const object = new Feed(ctx, env);
  return { object, env, ctx, calls, Feed, saved, clock: (n: number) => { now = n; } };
}

describe('official GTFS-RT normalization', () => {
  it('says a bus is full only when NJ Transit sends that, never from an unsent field or its usual "few seats"', () => {
    const load = (patch: Record<string, unknown>) => normalize(binaryFeed([{ id: 'v', vehicle: vehicle(patch) }]), 'vehicles', NOW).observations[0]!;
    expect(load({ occupancyStatus: 5 }).load).toBe('full');
    for (const patch of [{}, { occupancyStatus: 0 }, { occupancyStatus: 2 }, { occupancyStatus: 7 }]) expect(load(patch)).not.toHaveProperty('load');
  });
  it('decodes an exact canonical trip/date/route with its actual timestamp, and explicit stop prediction', () => {
    expect(normalize(gps(), 'vehicles', NOW)).toMatchObject({ feed: { state: 'ok', timestamp: NOW - 10_000 }, observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'bus-A', observedAt: NOW - 15_000 }] });
    expect(normalize(updates(), 'updates', NOW).updates[0]).toMatchObject({ cancelled: false, predictions: [{ stopIndex: 1, at: NOW + 300_000, observedAt: NOW - 20_000, kind: 'departure' }] });
  });
  it.each([
    { trip: { ...descriptor, startDate: '' }, timestamp: NOW / 1000 - 5 * 3600 }, { trip: { ...descriptor, startDate: '20261344' } },
    { trip: { ...descriptor, routeId: 'other' } }, { trip: { ...descriptor, directionId: 1 } },
    { trip: { ...descriptor, startDate: '20261107' } }, { trip: { ...descriptor, tripId: 'not-in-static-feed' } },
    { trip: { ...descriptor, scheduleRelationship: 1 } }, { timestamp: 0 }, { timestamp: NOW / 1000 + 31 },
    { vehicle: {} }, { position: { latitude: 91, longitude: 0 } },
  ])('does not invent a match/measurement for unsupported descriptor or position: %j', (patch) => {
    expect(normalize(binaryFeed([{ id: 'v', vehicle: vehicle(patch) }]), 'vehicles', NOW).observations).toEqual([]);
  });
  it('reads a time up to 30 seconds ahead as clock skew, at now, never later (Neon DEEP Nov 26)', () => {
    const ahead = normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ timestamp: NOW / 1000 + 5 }) }], { timestamp: NOW / 1000 + 1 }), 'vehicles', NOW);
    expect(ahead.feed).toEqual({ state: 'ok', timestamp: NOW });
    expect(ahead.observations).toHaveLength(1); expect(ahead.observations[0]).toMatchObject({ observedAt: NOW, sourceAt: NOW + 5000 });
    // The cadence census keeps NJ Transit's own clock (Codex, CodeRabbit #323).
    expect(ahead.presence?.[0]?.observedAt).toBe(NOW + 5000);
    const updated = normalize(binaryFeed([{ id: 'u', tripUpdate: update({ timestamp: NOW / 1000 + 30 }) }], { timestamp: NOW / 1000 }), 'updates', NOW);
    expect(updated.updates).toHaveLength(1); expect(updated.updates[0]).toMatchObject({ observedAt: NOW, sourceAt: NOW + 30_000 });
    // A time not ahead carries no second time.
    expect('sourceAt' in normalize(binaryFeed([{ id: 'v', vehicle: vehicle() }]), 'vehicles', NOW).observations[0]!).toBe(false);
  });
  it('distinguishes a deleted vehicle from an official trip cancellation', () => {
    expect(normalize(binaryFeed([{ id: 'v', isDeleted: true, vehicle: vehicle() }]), 'vehicles', NOW).observations).toEqual([]);
    expect(normalize(binaryFeed([{ id: 'u', tripUpdate: update({ trip: { ...descriptor, scheduleRelationship: 3 } }) }]), 'updates', NOW).updates[0]?.cancelled).toBe(true);
  });
  it('keeps a dated cancellation with no TripUpdate time at the feed header time, but no prediction without one (Codex review #454)', () => {
    for (const scheduleRelationship of [3, 7]) {
      const feed = normalize(binaryFeed([{ id: 'u', tripUpdate: update({ trip: { ...descriptor, scheduleRelationship }, timestamp: undefined }) }], { timestamp: NOW / 1000 - 10 }), 'updates', NOW);
      expect(feed.updates).toHaveLength(1);
      expect(feed.updates[0]).toMatchObject({ cancelled: true, observedAt: NOW - 10_000 });
    }
    expect(normalize(binaryFeed([{ id: 'u', tripUpdate: update({ timestamp: undefined }) }], { timestamp: NOW / 1000 - 10 }), 'updates', NOW).updates).toEqual([]);
  });
  it('requires both stop selectors to agree and does not infer predictions from skipped/no-data stops or delays', () => {
    const stops = [
      { stopSequence: 2, stopId: '3', departure: { time: NOW / 1000 + 2 } },
      { stopSequence: 2, stopId: '2', scheduleRelationship: 1, departure: { time: NOW / 1000 + 2 } },
      { stopSequence: 3, stopId: '3', scheduleRelationship: 2, departure: { time: NOW / 1000 + 2 } },
      { stopSequence: 1, stopId: '1', departure: { delay: 300 } },
    ];
    const out = normalize(binaryFeed([{ id: 'u', tripUpdate: update({ stopTimeUpdate: stops }) }]), 'updates', NOW).updates[0]!;
    expect(out.predictions).toEqual([]); expect(out.skippedStops).toEqual([1]);
  });
  it('rejects malformed/differential/future feeds and keeps old timestamps stale', () => {
    expect(normalize(new Uint8Array([255]), 'vehicles', NOW).feed.state).toBe('invalid');
    expect(normalize(binaryFeed([], { incrementality: 1 }), 'vehicles', NOW).feed.state).toBe('invalid');
    expect(normalize(binaryFeed([], { timestamp: NOW / 1000 + 31 }), 'vehicles', NOW).feed.state).toBe('invalid');
    expect(normalize(gps(), 'vehicles', NOW + 180_000).feed).toEqual({ state: 'stale', timestamp: NOW - 10_000 });
  });
});

describe('single paced private live relay', () => {
  it('authenticates once, coalesces concurrent requests and never sends a token/password to clients', async () => {
    const h = harness();
    const responses = await Promise.all([h.object.fetch(request()), h.object.fetch(request()), h.object.fetch(request())]);
    expect(h.calls).toHaveLength(3);
    for (const response of responses) {
      const text = await response.text(); expect(text).not.toContain('private-synthetic-token'); expect(text).not.toContain(creds.NJT_API_PASSWORD);
      const snapshot = parseLiveSnapshot(JSON.parse(text), ds, 'T1', '20261104', NOW);
      expect(snapshot.observations).toHaveLength(1); expect(snapshot.predictions).toHaveLength(1);
    }
    h.clock(NOW + 10_000); await h.object.fetch(request()); expect(h.calls).toHaveLength(3);
    // Cold start respects persisted token and pace; the next allowed poll reuses the token.
    const cold = new h.Feed(h.ctx, h.env); await cold.fetch(request()); expect(h.calls).toHaveLength(3);
    h.clock(NOW + 31_000); await cold.fetch(request()); expect(h.calls).toHaveLength(5);
    expect(h.calls.filter((s) => s.endsWith('authenticateUser'))).toHaveLength(1);
  });
  it('round-trips printable fleet identifiers through normalization, protocol and subsequent exact-vehicle queries', async () => {
    for (const vehicleId of ['NJT 5412', '165:1', 'bus.12', 'bus/12', 'autobús']) {
      const h = harness(() => binaryFeed([{ id: 'v', vehicle: vehicle({ vehicle: { id: vehicleId } }) }]));
      const url = new URL(request().url); url.searchParams.set('vehicle', vehicleId);
      const response = await createRouter(ds).fetch(new Request(url), h.env);
      expect(response.status).toBe(200);
      expect(parseLiveSnapshot(await response.json(), ds, 'T1', '20261104', NOW).observations[0]?.vehicleId).toBe(vehicleId);
    }
    const h = harness();
    for (const vehicleId of ['', ' ', 'a'.repeat(129), 'bad\u0000id']) {
      const url = new URL(request().url); url.searchParams.set('vehicle', vehicleId);
      expect((await createRouter(ds).fetch(new Request(url), h.env)).status).toBe(400);
      expect(normalize(binaryFeed([{ id: 'v', vehicle: vehicle({ vehicle: { id: vehicleId } }) }]), 'vehicles', NOW).observations).toEqual([]);
    }
    expect(h.calls).toHaveLength(0);
  });
  it('retains distinct buses and the locked vehicle reassignment after duplicate reports, within the packet bound', async () => {
    const reports = Array.from({ length: 12 }, (_, i) => ({ id: 'duplicate-' + i, vehicle: vehicle({ timestamp: NOW / 1000 - 20 + i }) }));
    reports.push({ id: 'second', vehicle: vehicle({ vehicle: { id: 'bus-B' }, timestamp: NOW / 1000 - 1 }) });
    reports.push({ id: 'reassigned', vehicle: vehicle({ trip: { ...descriptor, tripId: 'T2' }, vehicle: { id: 'locked-bus' }, timestamp: NOW / 1000 - 2 }) });
    const h = harness(() => binaryFeed(reports));
    const snapshot = parseLiveSnapshot(await (await h.object.fetch(request('/v1/live?trip=T1&date=20261104&vehicle=locked-bus'))).json(), ds, 'T1', '20261104', NOW);
    expect(snapshot.observations).toHaveLength(3);
    expect(snapshot.observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ vehicleId: 'bus-A', observedAt: NOW - 9000 }),
      expect.objectContaining({ vehicleId: 'bus-B' }),
      expect.objectContaining({ vehicleId: 'locked-bus', tripInstanceId: 'T2@20261104' }),
    ]));
    // The public status page names no vehicle (Neon DEEP Nov 26: it used to show the newest one).
    const profile = await (await h.object.fetch(request('/v1/status'))).text();
    expect(profile).not.toContain('bus-B'); expect(profile).not.toContain('locked-bus');
    // The deploy check gets only the newest fresh bus's trip and date, then reads it through public /v1/live (Codex, #322).
    expect(JSON.parse(profile).exampleTrip).toMatch(/^T[12]@20261104$/);
    for (let i = 0; i < 15; i++) reports.push({ id: 'extra-' + i, vehicle: vehicle({ vehicle: { id: 'extra-' + i } }) });
    const crowded = harness(() => binaryFeed(reports));
    const limited = parseLiveSnapshot(await (await crowded.object.fetch(request('/v1/live?trip=T1&date=20261104&vehicle=locked-bus'))).json(), ds, 'T1', '20261104', NOW);
    expect(limited.observations).toHaveLength(10);
    expect(limited.observations.some((o) => o.vehicleId === 'locked-bus')).toBe(true);
    expect(new Set(limited.observations.filter((o) => o.tripInstanceId === 'T1@20261104').map((o) => o.vehicleId)).size).toBeGreaterThan(1);
  });
  it('rejects newest equal-time contradictory locked fixes while retaining distinct buses and reassignment evidence', async () => {
    for (const reverse of [false, true]) {
      const reports = [
        { id: 'a', vehicle: vehicle() },
        { id: 'a-conflict', vehicle: vehicle({ position: { latitude: 40.88, longitude: -74.04 } }) },
        { id: 'b', vehicle: vehicle({ vehicle: { id: 'bus-B' } }) },
        { id: 'moving', vehicle: vehicle({ vehicle: { id: 'locked-bus' }, trip: { ...descriptor, tripId: 'T2' } }) },
      ];
      if (reverse) reports.reverse();
      const h = harness(() => binaryFeed(reports));
      const snapshot = parseLiveSnapshot(await (await h.object.fetch(request('/v1/live?trip=T1&date=20261104&vehicle=locked-bus'))).json(), ds, 'T1', '20261104', NOW);
      expect(snapshot.vehicles.state).toBe('invalid');
      expect(snapshot.observations.some(o => o.vehicleId === 'bus-A')).toBe(false);
      expect(snapshot.observations).toEqual(expect.arrayContaining([
        expect.objectContaining({ vehicleId: 'bus-B', tripInstanceId: 'T1@20261104' }),
        expect.objectContaining({ vehicleId: 'locked-bus', tripInstanceId: 'T2@20261104' }),
      ]));
    }
  });
  it('accepts identical newest duplicates and a newer resolved sample without letting old contradictions win', async () => {
    const reports = [{ id: 'old-a', vehicle: vehicle() }, { id: 'old-b', vehicle: vehicle({ position: { latitude: 40.88, longitude: -74.04 } }) },
      { id: 'new-a', vehicle: vehicle({ timestamp: NOW / 1000 - 1 }) }, { id: 'new-b', vehicle: vehicle({ timestamp: NOW / 1000 - 1 }) }];
    const h = harness(() => binaryFeed(reports));
    const snapshot = parseLiveSnapshot(await (await h.object.fetch(request())).json(), ds, 'T1', '20261104', NOW);
    expect(snapshot.vehicles.state).toBe('ok'); expect(snapshot.observations).toHaveLength(1);
    expect(snapshot.observations[0]?.observedAt).toBe(NOW - 1000);
  });
  it('drops old normalized stop indices after a schedule change while preserving token reuse and pacing', async () => {
    const h = harness(); await h.object.fetch(request());
    const changed = structuredClone(ds); changed.meta.feedVersion = 'next-feed';
    const Next = createFeedClass(changed, (async () => { throw new Error('Must not poll before paced deadline'); }) as typeof fetch, () => NOW + 1000);
    const next = new Next(h.ctx, h.env), packet = await (await next.fetch(request())).json();
    expect(packet.feedVersion).toBe('next-feed'); expect(packet.observations).toEqual([]); expect(packet.predictions).toEqual([]);
    expect((h.saved.get('state-v1') as { token: unknown }).token).toBeDefined();
  });
  it('does not turn receipt time into an observation timestamp', async () => {
    const h = harness(); await h.object.fetch(request()); h.clock(NOW + 180_000);
    const snapshot = await (await h.object.fetch(request())).json();
    expect(snapshot.receivedAt).toBe(NOW + 180_000); expect(snapshot.vehicles.state).toBe('stale');
    expect(snapshot.observations[0].observedAt).toBe(NOW - 15_000);
  });
  it('keeps an unavailable feed unknown, paces failed requests and backs off failed authentication', async () => {
    let calls = 0;
    const ctx = { storage: { get: async <T,>() => undefined as T | undefined, put: async () => {} }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async () => { calls++; throw new Error(creds.NJT_API_PASSWORD); }) as typeof fetch, () => NOW);
    const h = harness(), instance = new Feed(ctx, h.env);
    const text = await (await instance.fetch(request())).text();
    expect(text).not.toContain(creds.NJT_API_PASSWORD); expect(JSON.parse(text).vehicles.state).toBe('unavailable');
    await instance.fetch(request()); expect(calls).toBe(1);
  });
  it('routes only approved-origin read requests and known active trips, and serves the canonical static feed', async () => {
    const h = harness(), router = createRouter(ds);
    expect((await router.fetch(new Request(request(), { method: 'POST' }), h.env)).status).toBe(405);
    expect((await router.fetch(new Request(request(), { headers: { origin: 'https://bad.example' } }), h.env)).status).toBe(403);
    for (const path of ['/v1/live?trip=other&date=20261104', '/v1/live?trip=T1&date=20261301', '/v1/live?trip=T1&date=20261107']) {
      expect((await router.fetch(request(path), h.env)).status).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
    const schedule = await router.fetch(request('/v1/schedule'), h.env); expect(await schedule.json()).toMatchObject({ meta: { realtime: { provider: 'njt-bus-g2' } } });
    const options = await router.fetch(new Request(request(), { method: 'OPTIONS' }), h.env); expect(options.status).toBe(204);
    const status = await (await router.fetch(request('/v1/status'), h.env)).json(); expect(status.reportingBuses).toBe(1); expect(status.example).toBeUndefined();
  });
});

describe('safe live protocol and existing lock', () => {
  it('requires a compatible version, fixed trip and sane source timestamps', async () => {
    const h = harness(), packet = await (await h.object.fetch(request())).json();
    expect(parseLiveSnapshot(packet, ds, 'T1', '20261104', NOW).source).toBe(LIVE_SOURCE);
    for (const patch of [{ feedVersion: 'changed' }, { tripInstanceId: 'T2@20261104' }, { receivedAt: NOW + 60_000 }, { observations: [{ vehicleId: 'A' }] }]) {
      expect(() => parseLiveSnapshot({ ...packet, ...patch }, ds, 'T1', '20261104', NOW)).toThrow();
    }
    expect(liveApiUrl('https://dale-live.test.workers.dev')).toBeDefined();
    for (const url of ['http://dale-live.test.workers.dev', 'https://evil.example', 'https://dale-live.test.workers.dev/?token=secret']) expect(liveApiUrl(url)).toBeUndefined();
    // The laptop read-through is accepted only on the dev server, and only as plain localhost with a port.
    expect(liveApiUrl('http://localhost:5199')).toBeUndefined();
    expect(liveApiUrl('http://localhost:5199', true)).toBe('http://localhost:5199');
    for (const url of ['http://evil.example', 'http://localhost:5199/v1', 'http://localhost:5199?x=1', 'http://localhost.evil.example:5199/live', 'https://evil.example']) expect(liveApiUrl(url, true)).toBeUndefined();
  });
  it.each(['confirm_pending', 'reject_pending'] as const)('keeps GPS loss visible when %s follows a missing feed', (type) => {
    let session = createBusSession(dep(), NOW - 30_000);
    const point = { tripInstanceId: dep().tripInstanceId, vehicleId: 'A', observedAt: NOW - 2000, lat: 40.89, lon: -74.04 };
    session = reduceBusSession(session, { type: 'observation', source: 'official', receivedAt: NOW, obs: point });
    session = reduceBusSession(session, { type: 'observation', source: 'official', receivedAt: NOW, obs: { ...point, vehicleId: 'B', observedAt: NOW - 1000 } });
    expect(session.lock.status).toBe('needs_confirmation');
    session = reduceBusSession(session, { type: 'feed_status', tripInstanceId: dep().tripInstanceId, state: 'missing', now: NOW });
    session = reduceBusSession(session, { type, now: NOW });
    expect(session.lock.status).toBe('stale'); expect(gpsLost(session, NOW)).toBe(true);
    expect(session.lock.vehicleId).toBe(type === 'confirm_pending' ? 'B' : 'A');
  });
  it('falls back immediately on a checked feed gap without changing identity, cancelling or inventing observations', () => {
    let session = createBusSession(dep(), NOW - 30_000);
    session = reduceBusSession(session, { type: 'observation', source: 'official', receivedAt: NOW, obs: { tripInstanceId: dep().tripInstanceId, vehicleId: 'A', observedAt: NOW - 1000, lat: 40.89, lon: -74.04 } });
    session = reduceBusSession(session, { type: 'feed_status', tripInstanceId: dep().tripInstanceId, state: 'missing', now: NOW });
    expect(session.lock.status).toBe('stale'); expect(gpsLost(session, NOW)).toBe(true);
    expect(reduceBusSession(session, { type: 'tick', now: NOW + 1000 }).lock.status).toBe('stale');
    expect(session.lock.vehicleId).toBe('A'); expect(session.history).toHaveLength(1); expect(session.lock.tripInstanceId).toBe(dep().tripInstanceId);
    session = reduceBusSession(session, { type: 'feed_status', tripInstanceId: dep().tripInstanceId, state: 'ok', now: NOW + 1000 });
    expect(session.lock.status).toBe('tracked');
  });
});


describe('bounded private NJ Transit client', () => {
  it('does not accept string False or log echoed credentials', async () => {
    const log = vi.spyOn(console, 'log'), error = vi.spyOn(console, 'error');
    await expect(authenticate(creds, (async () => Response.json({ Authenticated: 'False', UserToken: 'do-not-use' })) as typeof fetch)).rejects.toThrow('access-denied');
    await expect(njtRequest('getVehiclePositions', { token: 'private-token' }, 100, (async () => { throw new Error('private-token'); }) as typeof fetch)).rejects.toThrow('network-error');
    expect(log).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
  });
  it('bounds response size and refuses redirects before a token can reach another host', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual'); return new Response('x'.repeat(101));
    }) as unknown as typeof fetch;
    await expect(njtRequest('getTripUpdates', { token: 'private-token' }, 100, fetchImpl)).rejects.toThrow('response-too-large');
  });
  it('refuses redirects without sending the token to a second host', async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/collect' } });
    }) as unknown as typeof fetch;
    await expect(njtRequest('getVehiclePositions', { token: 'synthetic-private-token' }, 100, fetchImpl)).rejects.toThrow('redirect-refused');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(fetchImpl).mock.calls[0]![0])).toBe('https://pcsdata.njtransit.com/api/GTFSG2/getVehiclePositions');
  });
  it('classifies HTTP-200 JSON errors after long leading whitespace or past 16 KiB (Codex review #454)', async () => {
    const answer = (body: string) => (async () => new Response(body)) as typeof fetch;
    const padded = ' '.repeat(32) + JSON.stringify({ errorMessage: 'Invalid token.' });
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024 * 1024, answer(padded))).rejects.toThrow('access-denied');
    const large = JSON.stringify({ errorMessage: 'Daily usage limit reached', detail: 'x'.repeat(20_000) });
    await expect(njtRequest('getTripUpdates', { token: 't' }, 1024 * 1024, answer(large))).rejects.toThrow('rate-limited');
    // A protobuf feed (first byte 0x0a, the header tag) still passes through untouched.
    const feed = new Uint8Array([0x0a, 0x05, 0x0a, 0x03, 0x32, 0x2e, 0x30]);
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024, (async () => new Response(feed)) as typeof fetch)).resolves.toEqual(feed);
  });
  it('never passes a JSON object or list from any GTFS-Realtime feed as feed bytes (Neon review of #454)', async () => {
    const answer = (body: string) => (async () => new Response(body)) as typeof fetch;
    for (const endpoint of ['getVehiclePositions', 'getTripUpdates', 'getAlerts'] as const) {
      for (const body of [JSON.stringify({ status: 'maintenance' }), '\n  ' + JSON.stringify([{ note: 'synthetic' }]), JSON.stringify({ errorMessage: null })]) {
        await expect(njtRequest(endpoint, { token: 't' }, 1024 * 1024, answer(body))).rejects.toThrow('invalid-response');
        await expect(njtRequest(endpoint, { token: 't' }, 1024 * 1024, answer(body), 15_000, 'rail-gtfsrt')).rejects.toThrow('invalid-response');
      }
    }
    // A real feed whose header is 123 or 91 bytes long starts 0x0a then '{' or '[', so it looks like JSON. It decodes
    // as GTFS-Realtime, so it still passes on every feed, the bus alerts archive included (Codex review of #454).
    for (const length of [0x7b, 0x5b]) {
      // A version "2.0" header padded by an extension field the bindings do not know, as an agency may add.
      const feed = new Uint8Array([0x0a, length, ...bindings.transit_realtime.FeedHeader.encode({ gtfsRealtimeVersion: '2.0' }).finish(), 0x7a, length - 7, ...new Array(length - 7).fill(0x61)]);
      expect(bindings.transit_realtime.FeedMessage.decode(feed).header.gtfsRealtimeVersion).toBe('2.0');
      expect([feed[0], feed[1]]).toEqual([0x0a, length]);
      for (const api of ['bus', 'rail-gtfsrt'] as const) {
        for (const endpoint of ['getVehiclePositions', 'getTripUpdates', 'getAlerts'] as const) {
          await expect(njtRequest(endpoint, { token: 't' }, 1024, (async () => new Response(feed)) as typeof fetch, 15_000, api)).resolves.toEqual(feed);
        }
      }
    }
    // A cut-off protobuf that only starts like that is refused, not saved.
    const cut = new Uint8Array([0x0a, 0x7b, 0x0a, 0x03, 0x32, 0x2e, 0x30]);
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024, (async () => new Response(cut)) as typeof fetch)).rejects.toThrow('invalid-response');
  });
  it('refuses cut-off and oversized JSON (Codex review of #454)', async () => {
    const answer = (body: BodyInit) => (async () => new Response(body)) as typeof fetch;
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(' '.repeat(1025) + '{"status":')]);
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024 * 1024, answer(bom))).rejects.toThrow('invalid-response');
    const list = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ note: `synthetic ${i}` })));
    expect(list.length).toBeGreaterThan(64 * 1024);
    await expect(njtRequest('getTripUpdates', { token: 't' }, 4 * 1024 * 1024, answer(list))).rejects.toThrow('invalid-response');
  });
  it('refuses JSON strings, numbers, true, false and null, and classifies a large rate-limit reply (Codex review of #454)', async () => {
    const answer = (body: BodyInit) => (async () => new Response(body)) as typeof fetch;
    for (const api of ['bus', 'rail-gtfsrt'] as const) {
      await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024, answer('"Invalid token."'), 15_000, api)).rejects.toThrow('access-denied');
      for (const body of ['null', 'true', 'false', '42', '-1', '"synthetic"', '\n  null']) {
        await expect(njtRequest('getTripUpdates', { token: 't' }, 1024, answer(body), 15_000, api)).rejects.toThrow('invalid-response');
      }
    }
    const limit = JSON.stringify({ errorMessage: 'Daily usage limit reached', detail: 'x'.repeat(100_000) });
    expect(limit.length).toBeGreaterThan(64 * 1024);
    await expect(njtRequest('getTripUpdates', { token: 't' }, 1024 * 1024, answer(limit), 15_000, 'rail-gtfsrt')).rejects.toThrow('rate-limited');
  });
  it('reads only the start of NJ Transit\'s error message, escapes decoded, and never takes whitespace for a feed header (Codex review of #454)', async () => {
    const answer = (body: BodyInit) => (async () => new Response(body)) as typeof fetch;
    const token = JSON.stringify({ errorMessage: 'Invalid token.' });
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024, answer('\n \n\n' + ' '.repeat(30) + token))).rejects.toThrow('access-denied');
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024, answer('{"errorMessage":"Invalid\\u0020token."}'), 15_000, 'rail-gtfsrt')).rejects.toThrow('access-denied');
    await expect(njtRequest('getTripUpdates', { token: 't' }, 1024, answer(JSON.stringify({ errorMessage: 'Daily usage limit:40000.' })))).rejects.toThrow('rate-limited');
    for (const body of [{ errorMessage: ' Invalid token.' }, { errorMessage: 'Maintenance', detail: 'This is not a daily usage limit error' }, { errorMessage: 'Service paused; invalid token checks are off' }, { status: 'Invalid token.' }]) {
      await expect(njtRequest('getTripUpdates', { token: 't' }, 1024, answer(JSON.stringify(body)), 15_000, 'rail-gtfsrt')).rejects.toThrow('invalid-response');
    }
  });
  it('passes a real large feed whose header length looks like JSON (Codex review of #454)', async () => {
    const entity = Array.from({ length: 4000 }, (_, i) => ({ id: `e${i}`, vehicle: { trip: { tripId: `synthetic-trip-${i}` }, position: { latitude: 40.7, longitude: -74 } } }));
    const plain = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0' }, entity }).finish();
    for (const length of [0x7b, 0x5b, 0x22, 0x31]) {
      // A version "2.0" header made longer by an extension field the bindings do not know, as an agency may add.
      const header = [...bindings.transit_realtime.FeedHeader.encode({ gtfsRealtimeVersion: '2.0' }).finish(), 0x7a, length - 7, ...new Array(length - 7).fill(0x61)];
      const feed = new Uint8Array([0x0a, length, ...header, ...plain.subarray(7)]);
      expect(bindings.transit_realtime.FeedMessage.decode(feed).entity).toHaveLength(4000);
      expect([feed[0], feed[1]]).toEqual([0x0a, length]);
      expect(feed.byteLength).toBeGreaterThan(64 * 1024);
      const out = await njtRequest('getVehiclePositions', { token: 't' }, 4 * 1024 * 1024, (async () => new Response(feed)) as typeof fetch);
      expect(Buffer.from(out).equals(Buffer.from(feed))).toBe(true);
    }
    // A feed written entities first does not look like JSON, so it passes untouched.
    const entityFirst = bindings.transit_realtime.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0' }, entity: [] }).finish();
    const entityBytes = bindings.transit_realtime.FeedEntity.encode({ id: 'e1' }).finish();
    const reordered = new Uint8Array([0x12, entityBytes.length, ...entityBytes, ...entityFirst]);
    await expect(njtRequest('getAlerts', { token: 't' }, 1024, (async () => new Response(reordered)) as typeof fetch)).resolves.toEqual(reordered);
  });
  it('classifies JSON after a BOM, past 1 KiB of whitespace and above 1 MiB (CodeRabbit review of #454)', async () => {
    const answer = (body: BodyInit) => (async () => new Response(body)) as typeof fetch;
    const token = JSON.stringify({ errorMessage: 'Invalid token.' });
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(token)]);
    await expect(njtRequest('getAlerts', { token: 't' }, 1024 * 1024, answer(bom))).rejects.toThrow('access-denied');
    await expect(njtRequest('getVehiclePositions', { token: 't' }, 1024 * 1024, answer(' '.repeat(1025) + JSON.stringify({ status: 'maintenance' })))).rejects.toThrow('invalid-response');
    const big = JSON.stringify({ status: 'maintenance', detail: 'x'.repeat(1024 * 1024 + 10) });
    await expect(njtRequest('getTripUpdates', { token: 't' }, 4 * 1024 * 1024, answer(big))).rejects.toThrow('invalid-response');
    // A large protobuf feed still passes through untouched.
    const feed = new Uint8Array(2 * 1024 * 1024); feed.set([0x0a, 0x05, 0x0a, 0x03, 0x32, 0x2e, 0x30]);
    // Byte compare, not toEqual: a deep compare of 2 MiB takes seconds and can hit the test timeout.
    const out = await njtRequest('getVehiclePositions', { token: 't' }, 4 * 1024 * 1024, answer(feed));
    expect(Buffer.from(out).equals(Buffer.from(feed))).toBe(true);
  });
  it('enforces a deadline through a stalled body read without returning raw errors', async () => {
    vi.useFakeTimers();
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array([1])); init?.signal?.addEventListener('abort', () => controller.error(new Error('private-token')));
    } }))) as typeof fetch;
    const checked = expect(njtRequest('getTripUpdates', { token: 'private-token' }, 100, fetchImpl, 30)).rejects.toThrow('timed-out');
    await vi.advanceTimersByTimeAsync(31); await checked; expect(vi.getTimerCount()).toBe(0);
  });
});

describe('bus login retry timing', () => {
  function retryHarness() {
    let down = true;
    const h = harness(gps, () => { if (down) throw new Error('synthetic network failure'); });
    let object = h.object;
    return {
      ...h,
      poll: async (minutes: number) => {
        h.clock(NOW + minutes * 60_000);
        return (await object.fetch(request('/v1/status'))).json();
      },
      logins: () => h.calls.filter(call => call.endsWith('authenticateUser')).length,
      restart: () => { object = new h.Feed(h.ctx, h.env); },
      setDown: (value: boolean) => { down = value; },
    };
  }

  it('waits past one minute and retries a failed login at two minutes', async () => {
    const h = retryHarness();
    const first = await h.poll(0);
    expect((await h.poll(1)).connectionFailures.authentication).toEqual(first.connectionFailures.authentication);
    expect(h.logins()).toBe(1);
    await h.poll(2);
    expect(h.logins()).toBe(2);
  });

  it('waits 2, 5, 15, 30, 60 and 60 minutes after consecutive failures', async () => {
    const h = retryHarness();
    await h.poll(0);
    let at = 0, attempts = 1;
    for (const wait of [2, 5, 15, 30, 60, 60]) {
      at += wait;
      await h.poll(at - 1);
      expect(h.logins()).toBe(attempts);
      await h.poll(at);
      expect(h.logins()).toBe(++attempts);
    }
  });

  it('keeps the five-minute delay after the second failure across restart', async () => {
    const h = retryHarness();
    await h.poll(0);
    await h.poll(2);
    h.restart();
    await h.poll(6);
    expect(h.logins()).toBe(2);
    await h.poll(7);
    expect(h.logins()).toBe(3);
  });

  it('resets the delay on success and retries immediately at expiry', async () => {
    const h = retryHarness();
    await h.poll(0);
    await h.poll(2);
    h.setDown(false);
    expect((await h.poll(7)).connectionFailures.authentication).toBeUndefined();
    const saved = h.saved.get('state-v1') as { token: { expiresAt: number } };
    saved.token.expiresAt = NOW + 8 * 60_000;
    h.restart();
    h.setDown(true);
    await h.poll(8);
    expect(h.logins()).toBe(4);
    await h.poll(9);
    expect(h.logins()).toBe(4);
    await h.poll(10);
    expect(h.logins()).toBe(5);
  });

  it('stops retrying failed logins at the rolling cap and resumes when a slot frees up', async () => {
    const h = retryHarness();
    for (const at of [0, 2, 7, 22, 52, 112, 172, 232, 292, 352]) await h.poll(at);
    expect(h.logins()).toBe(10);
    await h.poll(412);
    await h.poll(1439);
    expect(h.logins()).toBe(10);
    await h.poll(1440);
    expect(h.logins()).toBe(11);
  });

  it('treats a legacy login cut off mid-call as a failure: two minutes, not an instant retry (Neon, #486)', async () => {
    const h = retryHarness();
    await h.poll(0);
    const saved = h.saved.get('state-v1') as { authFailures?: number; failures?: { authentication?: unknown } };
    delete saved.authFailures; delete saved.failures?.authentication;
    h.restart();
    await h.poll(1);
    expect(h.logins()).toBe(1);
    await h.poll(2);
    expect(h.logins()).toBe(2);
  });

  it('uses two minutes for a legacy failure and no delay after a legacy success', async () => {
    for (const failed of [true, false]) {
      const h = retryHarness();
      h.setDown(failed);
      await h.poll(0);
      const saved = h.saved.get('state-v1') as { authFailures?: number; token?: { expiresAt: number } };
      delete saved.authFailures;
      if (saved.token) saved.token.expiresAt = NOW + 60_000;
      h.restart();
      await h.poll(1);
      expect(h.logins()).toBe(failed ? 1 : 2);
      if (failed) {
        await h.poll(2);
        expect(h.logins()).toBe(2);
      }
    }
  });
});

describe('fixed secret-safe connection diagnostics', () => {
  it('keeps configuration failure distinct and preserves its cause during cooldown', async () => {
    let now = NOW;
    const saved = new Map<string, unknown>();
    const ctx = { storage: { get: async <T,>(k: string) => saved.get(k) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async () => { throw new Error('must-not-call-without-credentials'); }) as typeof fetch, () => now);
    const object = new Feed(ctx, { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', FEED: { idFromName: () => '', get: () => object } });
    const first = await (await object.fetch(request('/v1/status'))).json();
    expect(first.connectionFailures.authentication).toEqual({ code: 'configuration-missing', at: NOW });
    now += 31_000;
    const retry = await (await object.fetch(request('/v1/status'))).json();
    expect(retry.connectionFailures.authentication).toEqual(first.connectionFailures.authentication);
    expect(retry.vehicles.state).toBe('unavailable');
  });
  it('distinguishes upstream authorization and rate-limit failures without leaking response content', async () => {
    const ctx = { storage: { get: async <T,>() => undefined as T | undefined, put: async () => {} }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async (url: RequestInfo | URL) => {
      if (String(url).endsWith('authenticateUser')) return Response.json({ Authenticated: true, UserToken: 'secret-token' });
      return new Response('secret-token and password', { status: String(url).endsWith('getVehiclePositions') ? 403 : 429 });
    }) as typeof fetch, () => NOW);
    const object = new Feed(ctx, { ...creds, FEED: { idFromName: () => '', get: () => object } });
    const text = await (await object.fetch(request('/v1/status'))).text();
    expect(text).not.toContain('secret-token'); expect(text).not.toContain(creds.NJT_API_PASSWORD);
    expect(JSON.parse(text).connectionFailures).toEqual({ vehicles: { code: 'access-denied', at: NOW }, updates: { code: 'rate-limited', at: NOW } });
  });
  it('retains endpoint failures through cooldown and cold restart, then clears only the successfully retried endpoint', async () => {
    let now = NOW, recover = false;
    const saved = new Map<string, unknown>();
    const ctx = { storage: { get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async (url: RequestInfo | URL) => {
      if (String(url).endsWith('authenticateUser')) return Response.json({ Authenticated: true, UserToken: 'private-token' });
      if (recover && String(url).endsWith('getVehiclePositions')) return new Response(new Uint8Array(gps()).buffer);
      // Both feeds refuse the token, so it is dropped and re-login waits for the cooldown.
      return new Response('private-error-body', { status: recover ? 429 : 403 });
    }) as typeof fetch, () => now);
    const env = { ...creds, FEED: { idFromName: () => '', get: () => object } };
    const object = new Feed(ctx, env);
    const first = await (await object.fetch(request('/v1/status'))).json();
    expect(first.connectionFailures.vehicles).toEqual({ code: 'access-denied', at: NOW });
    now += 31_000;
    const cold = new Feed(ctx, env), cooling = await (await cold.fetch(request('/v1/status'))).json();
    expect(cooling.connectionFailures.vehicles).toEqual(first.connectionFailures.vehicles);
    expect(cooling.connectionFailures.updates).toEqual(first.connectionFailures.updates);
    expect(cooling.connectionFailures.authentication.code).toBe('authentication-cooldown');
    recover = true; now = NOW + 3600_000;
    const text = await (await cold.fetch(request('/v1/status'))).text(), retry = JSON.parse(text);
    expect(retry.connectionFailures.authentication).toBeUndefined();
    expect(retry.connectionFailures.vehicles).toBeUndefined();
    expect(retry.connectionFailures.updates).toEqual({ code: 'rate-limited', at: now });
    expect(text).not.toContain('private-token'); expect(text).not.toContain('private-error-body');
  });
  it('keeps the one-hour wait for a legacy refused token after restart (Neon, #486 delta 1)', async () => {
    let now = NOW, logins = 0;
    const saved = new Map<string, unknown>();
    const ctx = { storage: { get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async (url: RequestInfo | URL) => {
      if (String(url).endsWith('authenticateUser')) { logins++; return Response.json({ Authenticated: true, UserToken: 'private-token' }); }
      return new Response('private-error-body', { status: 403 });
    }) as typeof fetch, () => now);
    const env = { ...creds, FEED: { idFromName: () => '', get: () => object } };
    const object = new Feed(ctx, env);
    expect((await (await object.fetch(request('/v1/status'))).json()).connectionFailures.vehicles).toEqual({ code: 'access-denied', at: NOW });
    expect(logins).toBe(1);
    const state = saved.get('state-v1') as { authFailures?: number; token?: unknown };
    expect(state.token).toBeUndefined();
    delete state.authFailures;
    for (const minute of [2, 59]) {
      now = NOW + minute * 60_000;
      await new Feed(ctx, env).fetch(request('/v1/status'));
      expect(logins).toBe(1);
    }
    now = NOW + 60 * 60_000;
    await new Feed(ctx, env).fetch(request('/v1/status'));
    expect(logins).toBe(2);
  });

  it('logs in at most ten times a rolling day while every token is refused (Neon DEEP Nov 26)', async () => {
    let now = NOW, logins = 0;
    const saved = new Map<string, unknown>();
    const ctx = { storage: { get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async (url: RequestInfo | URL) => {
      if (String(url).endsWith('authenticateUser')) { logins++; return Response.json({ Authenticated: true, UserToken: 'private-token' }); }
      return new Response('refused', { status: 403 });
    }) as typeof fetch, () => now);
    const object = new Feed(ctx, { ...creds, FEED: { idFromName: () => '', get: () => object } });
    // One status read an hour for a day: the hourly cooldown alone would allow 24 logins.
    for (let hour = 0; hour < 24; hour++) { now = NOW + hour * 3600_000; await object.fetch(request('/v1/status')); }
    expect(logins).toBe(10);
    // A day after the first login, its slot frees up again.
    now = NOW + 24 * 3600_000; await object.fetch(request('/v1/status'));
    expect(logins).toBe(11);
  });
  it('allows only fixed NjtError categories and discards arbitrary error messages and codes', async () => {
    const { safeNjtFailure, NjtError } = await import('../../worker/njt-client');
    expect(safeNjtFailure(new Error('password-secret'))).toBe('unknown-error');
    expect(safeNjtFailure(new NjtError('token-secret'))).toBe('unknown-error');
    expect(safeNjtFailure(new NjtError('timed-out'))).toBe('timed-out');
    expect(safeNjtFailure(new NjtError('network-error'))).toBe('network-error');
    expect(safeNjtFailure(new NjtError('sql-write-budget'))).toBe('sql-write-budget');
  });
});

describe('known legacy pre-network transport failure migration', () => {
  it.each([
    { version: undefined, code: 'network-error', token: undefined, retry: true },
    { version: undefined, code: 'access-denied', token: undefined, retry: false },
    { version: 2, code: 'network-error', token: undefined, retry: false },
    { version: undefined, code: 'network-error', token: { value: 'existing-synthetic-token', expiresAt: NOW + 3600_000 }, retry: true },
  ])('preserves pacing and releases only the known legacy no-token failure: %j', async ({ version, code, token, retry }) => {
    let now = NOW, calls: string[] = [];
    const saved = new Map<string, unknown>([['state-v1', { transportVersion: version, feedVersion: ds.meta.feedVersion, authAt: NOW - 1000, pollAt: NOW - 1000, token, failures: { authentication: { code, at: NOW - 1000 } } }]]);
    const ctx = { storage: { get: async <T,>(k: string) => structuredClone(saved.get(k)) as T | undefined, put: async (k: string, v: unknown) => { saved.set(k, structuredClone(v)); } }, blockConcurrencyWhile: async <T,>(f: () => Promise<T>) => f() };
    const Feed = createFeedClass(ds, (async (url: RequestInfo | URL) => {
      calls.push(String(url));
      if (String(url).endsWith('authenticateUser')) throw new Error('synthetic-transport-failure');
      return new Response(new Uint8Array(String(url).endsWith('getVehiclePositions') ? gps() : updates()).buffer);
    }) as typeof fetch, () => now);
    const env = { ...creds, FEED: { idFromName: () => '', get: () => object } }, object = new Feed(ctx, env);
    await object.fetch(request('/v1/status')); expect(calls).toHaveLength(0);
    expect((saved.get('state-v1') as { transportVersion: number }).transportVersion).toBe(2);
    now += 31_000; await object.fetch(request('/v1/status'));
    expect(calls.length > 0).toBe(retry);
    if (token) { expect(calls).toHaveLength(2); expect((saved.get('state-v1') as { token: unknown }).token).toEqual(token); }
    else if (retry) {
      expect(calls).toHaveLength(1);
      // A new transport failure survives a cold start without granting another migration retry.
      now += 31_000; await new Feed(ctx, env).fetch(request('/v1/status')); expect(calls).toHaveLength(1);
    }
  });
});

it('rejects non-string live states and prediction kinds without coercion', () => {
  const packet = {
    v: 1, source: LIVE_SOURCE, feedVersion: ds.meta.feedVersion, receivedAt: NOW, tripInstanceId: 'T1@20261104',
    vehicles: { state: 'ok' }, updates: { state: 'ok' }, observations: [], predictions: [], skippedStops: [],
  };
  expect(parseLiveSnapshot(packet, ds, 'T1', '20261104', NOW)).toEqual(packet);
  for (const malformed of [
    { vehicles: { state: ['ok'] } },
    { updates: { state: { toString: null } } },
    { predictions: [{ stopIndex: 0, at: NOW, observedAt: NOW, kind: ['arrival'] }] },
  ]) expect(() => parseLiveSnapshot({ ...packet, ...malformed }, ds, 'T1', '20261104', NOW)).toThrow('Invalid live bus response');
});
