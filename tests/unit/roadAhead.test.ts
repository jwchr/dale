import { describe, expect, it, vi } from 'vitest';
import { insidePhoto, isRoadAhead, minutesOf, onPhoto, PHOTO, placeShare, ROAD_AHEAD_PATH, ROAD_PLACES, ROAD_SIDES, roadCells, roadLines, roadRuns, roadVerdict, slowestSpot, speedStep, stretchMeters, type RoadLeg, type RoadSide } from '../../src/domain/roadAhead';
import { LOOKS_PER_DAY, readLegs, roadAhead, RoadAheadGate, roadAheadHealth, type RoadAheadEnv } from '../../worker/road-ahead';

const KEY = 'test-key-not-real', ORIGIN = 'https://jwchr.github.io';
/** Every stretch at this speed now and this one usually, in mph. */
const legs = (side: RoadSide, now: number, usual = now): RoadLeg[] => stretchMeters(side).map(m => [Math.round(m), Math.round(m / now * 2.23694), Math.round(m / usual * 2.23694)]);
const tomtom = (side: RoadSide, now = 60, usual = 30) => ({ routes: [{ legs: legs(side, now, usual).map(([lengthInMeters, travelTimeInSeconds, historicTrafficTravelTimeInSeconds]) => ({ summary: { lengthInMeters, travelTimeInSeconds, historicTrafficTravelTimeInSeconds } })) }] });
const sideOf = (url: string): RoadSide => url.split('/json')[0]!.split(':').length - 2 === roadLines.local.breaks.length - 1 ? 'local' : 'express';

function harness(answer: (side: RoadSide) => Response = side => Response.json(tomtom(side))) {
  const saved = new Map<string, unknown>(), clock = { now: Date.parse('2026-12-31T13:30:00Z') }, asked: { url: string; init: RequestInit }[] = [];
  const storage = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => { saved.set(key, value); }, sync: async () => {} };
  const gate = new RoadAheadGate(storage, () => clock.now);
  const env: RoadAheadEnv = { TOMTOM_KEY: KEY, ROUTING_GATE: { idFromName: name => name, get: () => gate } };
  const fetchImpl = (async (url: string, init: RequestInit) => { asked.push({ url, init }); return answer(sideOf(url)); }) as unknown as typeof fetch;
  return { env, storage, saved, clock, asked, look: (init: RequestInit = {}) => roadAhead(new Request('https://dale.test' + ROAD_AHEAD_PATH, { headers: { origin: ORIGIN }, ...init }), env, fetchImpl, () => clock.now) };
}

describe('the road’s own shape', () => {
  it.each(ROAD_SIDES)('runs about 12 miles from the Parkway to the Harlem River in stretches that join (%s)', side => {
    const { points, breaks } = roadLines[side], meters = stretchMeters(side);
    expect(breaks[0]).toBe(0);
    expect(breaks.at(-1)).toBe(points.length - 1);
    expect(breaks.every((at, i) => !i || at > breaks[i - 1]!)).toBe(true);
    expect(meters.reduce((sum, m) => sum + m, 0) / 1609.344).toBeCloseTo(12.2, 0);
    // One long stretch at most two miles: the lower level under the upper.
    expect(Math.max(...meters)).toBeLessThan(2000);
    expect(points.every(insidePhoto)).toBe(true);
    const shares = Object.values(ROAD_PLACES).map(place => placeShare(side, place));
    expect(shares).toEqual([...shares].sort((a, b) => a - b));
    // Port Authority's stretch: about 5 miles, from I-95 to the end.
    expect((1 - placeShare(side, ROAD_PLACES.i95)) * 12.2).toBeGreaterThan(5);
  });
  it('puts places where the photo has them', () => {
    // The George Washington Bridge's towers, read off the photo.
    const [x, y] = onPhoto([40.8515, -73.952]);
    expect(x / PHOTO.width).toBeCloseTo(0.82, 1);
    expect(y / PHOTO.height).toBeCloseTo(0.79, 1);
    expect(insidePhoto([40.9, -74.5])).toBe(false);
  });
});

describe('what the traffic means', () => {
  it.each([[61, 29, 'dont'], [49, 30, 'muchWorse'], [35, 30, 'worse'], [33, 30, 'usual'], [30, 30, 'usual'], [28, 30, 'usual'], [25, 30, 'lighter'], [14, 29, 'muchLighter'], [16, 14, 'usual'], [22, 14, 'worse'], [80, 60, 'worse']] as const)
  ('%i minutes against the usual %i is %s', (now, usual, verdict) => expect(roadVerdict({ now, usual })).toBe(verdict));
  it('adds the stretches up and colors each by its speed', () => {
    const local = legs('local', 60, 30);
    expect(minutesOf(local).now).toBe(12);
    expect(minutesOf(local).usual).toBeGreaterThan(23);
    expect(roadCells(local).reduce((sum, cell) => sum + cell.share, 0)).toBeCloseTo(1);
    expect([4, 10, 29.9, 30, 95].map(speedStep)).toEqual([0, 1, 2, 3, 4]);
    expect(roadRuns('local', local)).toHaveLength(1);
    const jam = local.map((leg, i): RoadLeg => i === 70 ? [leg[0], leg[1] * 10, leg[2]] : leg), runs = roadRuns('local', jam);
    expect(runs.map(({ step }) => step)).toEqual([4, 0, 4]);
    // Each run starts where the last one ended, so the road has no gaps.
    expect(runs[1]!.d.slice(1).split('L')[0]).toBe(runs[0]!.d.split('L').at(-1));
  });
  it('names the slowest place, and none while everything moves', () => {
    const express = legs('express', 60);
    expect(slowestSpot('express', express)).toBeUndefined();
    const at = (share: number) => slowestSpot('express', express.map((leg, i): RoadLeg => i === Math.round(share * 100) ? [leg[0], leg[1] * 8, leg[2]] : leg));
    expect(at(0.02)?.place).toBe('parkway');
    expect(at(0.36)?.place).toBe('hackensack');
    expect(at(0.77)).toEqual({ mph: expect.any(Number), place: 'fortLee' });
    expect(at(0.88)?.place).toBe('bridge');
    expect(at(0.98)?.place).toBe('manhattan');
  });
});

describe('the server’s look at TomTom', () => {
  it('asks once for each roadway, along its own shape, and passes on only seconds', async () => {
    const h = harness(), answer = await h.look(), data = await answer.json();
    expect(answer.status).toBe(200);
    expect(isRoadAhead(data)).toBe(true);
    expect(data).toEqual({ v: 1, at: h.clock.now, local: legs('local', 60, 30), express: legs('express', 60, 30) });
    expect(h.asked.map(({ url }) => sideOf(url)).sort()).toEqual(['express', 'local']);
    for (const { url, init } of h.asked) {
      const body = JSON.parse(String(init.body)) as { legs: { supportingPoints: { latitude: number; longitude: number }[] }[] }, side = sideOf(url);
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
      expect(new URL(url).searchParams.get('computeTravelTimeFor')).toBe('all');
      expect(body.legs).toHaveLength(roadLines[side].breaks.length - 1);
      // Where one stretch ends the next begins, or TomTom refuses the whole request.
      expect(body.legs.slice(1).every((leg, i) => JSON.stringify(leg.supportingPoints[0]) === JSON.stringify(body.legs[i]!.supportingPoints.at(-1)))).toBe(true);
    }
    expect(JSON.stringify([...h.saved])).toBe('[["road-looks",{"day":"2026-12-31","count":1}]]');
  });
  it('leaves out a roadway TomTom read as another road, and says so when neither is right', async () => {
    const wrong = tomtom('local');
    wrong.routes[0]!.legs[40]!.summary.lengthInMeters += 5000;
    expect(readLegs('local', wrong)).toBeUndefined();
    expect(readLegs('local', tomtom('express'))).toBeUndefined();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await (await harness(side => Response.json(side === 'local' ? wrong : tomtom(side))).look()).json()).toMatchObject({ local: null, express: expect.any(Array) });
    for (const none of [() => new Response(`no ${KEY}`, { status: 403 }), () => Response.json({ routes: [] }), () => { throw new Error(KEY); }]) {
      const answer = await harness(none).look();
      expect(answer.status).toBe(502);
      expect(await answer.text()).not.toContain(KEY);
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain(KEY);
    warn.mockRestore();
  });
  it('says a roadway is closed when TomTom marks a closure on it, though its seconds look like any day', async () => {
    const marked = (side: RoadSide, simpleCategory: string) => { const data = tomtom(side); return { routes: [{ ...data.routes[0]!, sections: [{ simpleCategory: 'JAM' }, { simpleCategory }] }] }; };
    const h = harness(side => Response.json(marked(side, side === 'local' ? 'ROAD_CLOSURE' : 'ROAD_WORK'))), data: unknown = await (await h.look()).json();
    expect(data).toMatchObject({ local: 'closed', express: expect.any(Array) });
    expect(isRoadAhead(data)).toBe(true);
    expect(h.asked.every(({ url }) => new URL(url).searchParams.get('sectionType') === 'traffic')).toBe(true);
    expect(await (await harness(side => Response.json(marked(side, 'ROAD_CLOSURE'))).look()).json()).toMatchObject({ local: 'closed', express: 'closed' });
  });
  it('stops at its own daily count, counted before TomTom is asked, and starts again the next day', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = harness();
    // All at once, so two looks can never share one place in the count.
    const all = await Promise.all(Array.from({ length: LOOKS_PER_DAY + 3 }, () => h.look()));
    expect(all.filter(({ status }) => status === 200)).toHaveLength(LOOKS_PER_DAY);
    expect(all.filter(({ status }) => status === 429)).toHaveLength(3);
    expect(h.asked).toHaveLength(2 * LOOKS_PER_DAY);
    expect(await roadAheadHealth(h.env)).toEqual({ day: LOOKS_PER_DAY });
    h.clock.now += 24 * 60 * 60_000;
    expect(await roadAheadHealth(h.env)).toEqual({ day: 0 });
    expect((await h.look()).status).toBe(200);
    // Two requests a look, and TomTom gives 20,000 a month to Dale and Dale Drive together.
    expect(LOOKS_PER_DAY * 2 * 31).toBeLessThan(10_000);
    warn.mockRestore();
  });
  it('asks nothing without a key, from another site, or when the count cannot be saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const off = harness(); delete off.env.TOMTOM_KEY;
    expect((await off.look()).status).toBe(503);
    const h = harness();
    expect((await h.look({ method: 'POST' })).status).toBe(405);
    expect((await h.look({ headers: { origin: 'https://example.com' } })).status).toBe(403);
    expect((await h.look({ headers: {} })).status).toBe(403);
    h.saved.set('road-looks', 'garbled');
    expect((await h.look()).status).toBe(503);
    h.saved.clear(); h.storage.sync = async () => { throw new Error('full'); };
    expect((await h.look()).status).toBe(503);
    expect(await roadAheadHealth({})).toEqual({ unavailable: true });
    expect([off, h].flatMap(({ asked }) => asked)).toEqual([]);
    warn.mockRestore();
  });
});

it('the phone refuses an answer with a missing or empty stretch', () => {
  const good = { v: 1, at: 1, local: legs('local', 60), express: null };
  expect(isRoadAhead(good)).toBe(true);
  expect(isRoadAhead({ ...good, local: 'closed' })).toBe(true);
  for (const bad of [null, {}, { ...good, v: 2 }, { ...good, local: null }, { ...good, local: good.local.slice(1) }, { ...good, local: good.local.map(([m, now]) => [m, now, 0]) }, { ...good, express: undefined }]) expect(isRoadAhead(bad)).toBe(false);
});
