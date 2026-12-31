import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ROAD_AHEAD_PATH, stretchMeters, type RoadSide } from '../../src/domain/roadAhead';
import { RoutingGate } from '../../worker/road-times';
import { createRouter } from '../../worker/service';
import { nyDataset } from '../helpers/nyNow';

const origin = 'https://jwchr.github.io', KEY = 'test-key-not-real';
type Env = Parameters<ReturnType<typeof createRouter>['fetch']>[1];
const untouched = () => new Proxy({}, { get: () => { throw new Error('The traffic must not reach saved history or the transit feed'); } });
const answer = (side: RoadSide) => ({ routes: [{ legs: stretchMeters(side).map(m => ({ summary: { lengthInMeters: Math.round(m), travelTimeInSeconds: 20, historicTrafficTravelTimeInSeconds: 30 } })) }] });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const legs = (JSON.parse(String(init.body)) as { legs: unknown[] }).legs.length;
    return Response.json(answer(legs === stretchMeters('local').length ? 'local' : 'express'));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup() {
  const objects = new Map<string, { saved: Map<string, unknown>; gate: RoutingGate }>();
  const env = {
    TOMTOM_KEY: KEY, PUBLIC_READS: { limit: async () => ({ success: true }) }, FEED: untouched(), HISTORY_ARCHIVE: untouched(),
    ROUTING_GATE: { idFromName: (name: string) => name, get: (name: string) => {
      if (!objects.has(name)) {
        const saved = new Map<string, unknown>();
        const storage = { get: async (key: string) => saved.get(key), put: async (key: string, value: unknown) => { saved.set(key, value); }, sync: async () => {} };
        objects.set(name, { saved, gate: new RoutingGate({ storage } as never, {} as never) });
      }
      return objects.get(name)!.gate;
    } },
  } as unknown as Env;
  return { objects, env, send: (from = origin) => createRouter(nyDataset()).fetch(new Request('https://worker.example.test' + ROAD_AHEAD_PATH, { headers: { origin: from, 'cf-connecting-ip': '192.0.2.1' } }), env) };
}

it('passes one look straight on, unsaved by any browser or by Dale, with only the count kept in an object of its own', async () => {
  const { objects, send } = setup(), response = await send();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  const text = await response.text();
  expect(JSON.parse(text)).toMatchObject({ v: 1, local: expect.any(Array), express: expect.any(Array) });
  expect(text).not.toContain(KEY);
  expect([...objects.keys()]).toEqual(['tomtom']);
  expect([...objects.get('tomtom')!.saved.values()]).toEqual([{ day: expect.any(String), count: 1 }]);
});

it('gives up on a counter that never answers, without asking TomTom', async () => {
  const { env } = setup(), late = new AbortController();
  env.ROUTING_GATE = { idFromName: (name: string) => name, get: () => ({ fetch: () => { late.abort(); return new Promise(() => {}); } }) } as never;
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(late.signal);
  const response = await createRouter(nyDataset()).fetch(new Request('https://worker.example.test' + ROAD_AHEAD_PATH, { headers: { origin } }), env);
  expect(response.status).toBe(503);
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses another site before anything is counted or asked', async () => {
  const { objects, send } = setup();
  expect((await send('https://example.test')).status).toBe(403);
  expect(objects.size).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});
