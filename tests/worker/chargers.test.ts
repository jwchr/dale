import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CHARGERS_DEADLINE } from '../../worker/chargers';
import { createRouter } from '../../worker/service';
import { charger, LIST_AT, question } from '../helpers/chargers';
import { nyDataset } from '../helpers/nyNow';

const origin = 'https://jwchr.github.io', path = 'https://worker.example.test/v1/chargers';
type Env = Parameters<ReturnType<typeof createRouter>['fetch']>[1];
const minute = JSON.parse(readFileSync('worker/wrangler.jsonc', 'utf8')).ratelimits[0].simple.limit as number;
const untouched = () => new Proxy({}, { get: () => { throw new Error('Chargers must not reach storage or the transit feed'); } });

function setup(nearby: ((query: unknown) => Promise<unknown>) | null = async () => ({ at: LIST_AT, rows: [charger(1)] })) {
  const ask = nearby && vi.fn(nearby);
  // Cloudflare's rule: a call passes while the count before it is below the limit, and a refused call adds nothing.
  const used = new Map<string, number>();
  const limit = async ({ key, delta = 1 }: { key: string; delta?: number }) => {
    const before = used.get(key) ?? 0;
    if (before >= minute) return { success: false };
    used.set(key, before + delta);
    return { success: true };
  };
  const env = { PUBLIC_READS: { limit }, FEED: untouched(), HISTORY_ARCHIVE: untouched(), ROUTING_GATE: untouched(), ...(ask && { CHARGERS: { nearby: ask } }) } as unknown as Env;
  const send = (body: BodyInit | undefined = JSON.stringify(question), { method = 'POST', from = origin as string | null, ip = '192.0.2.1' } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'cf-connecting-ip': ip };
    if (from) headers.origin = from;
    return createRouter(nyDataset()).fetch(new Request(path, { method, headers, ...(method === 'POST' && { body, duplex: 'half' }) }), env);
  };
  return { ask, send, used };
}
let logged: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  vi.useFakeTimers({ now: LIST_AT });
  logged = (['log', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => undefined));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('asks Dale Drive for one place and gives back its stations and the age of the list', async () => {
  const { ask, send } = setup();
  const response = await send(JSON.stringify({ ...question, lat: 40.912345, lon: -74.123456 }));
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ at: LIST_AT, rows: [charger(1)] });
  expect(ask!.mock.calls).toEqual([[{ ...question, lat: 40.912, lon: -74.123 }]]);
});

it.each([['no origin', null], ['another site', 'https://example.test']])('answers only Dale\'s own page: %s', async (_, from) => {
  const { ask, send } = setup();
  expect((await send(undefined, { from })).status).toBe(403);
  expect(ask).not.toHaveBeenCalled();
});

it('takes the place only in the body', async () => {
  const { ask, send } = setup();
  expect((await send(undefined, { method: 'GET' })).status).toBe(405);
  expect(ask).not.toHaveBeenCalled();
});

it.each(['', '{', '[]', JSON.stringify({ ...question, miles: 500 }), JSON.stringify({ ...question, pad: 'x'.repeat(600) })])('refuses a bad question without asking Dale Drive', async body => {
  const { ask, send } = setup();
  expect((await send(body)).status).toBe(400);
  expect(ask).not.toHaveBeenCalled();
});

it.each<[string, Parameters<typeof setup>[0]]>([
  ['is not connected', null], ['has no list', async () => null], ['fails', async () => { throw new Error('no chargers near 40.9, -74.1'); }], ['answers nonsense', async () => ({ at: LIST_AT, rows: [{ id: 1 }] })],
])('says unavailable when Dale Drive %s, and never logs the place', async (_, nearby) => {
  const response = await setup(nearby).send();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'chargers_unavailable' });
  expect(JSON.stringify(logged.map(spy => spy.mock.calls))).not.toMatch(/40\.9|74\.1/);
});

it('gives up on a Dale Drive that never answers', async () => {
  const pending = setup(() => new Promise(() => undefined)).send();
  await vi.advanceTimersByTimeAsync(CHARGERS_DEADLINE);
  expect((await pending).status).toBe(503);
});

it('gives up on a question that never finishes arriving', async () => {
  const { ask, send } = setup();
  const pending = send(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{')); } }));
  await vi.advanceTimersByTimeAsync(CHARGERS_DEADLINE);
  expect((await pending).status).toBe(400);
  expect(ask).not.toHaveBeenCalled();
});

it('gives one address 10 answers a minute, counts a home line together, and leaves its other requests alone', async () => {
  const { ask, send, used } = setup(); // Every question reaches a new copy of the Worker, so only Cloudflare's count can hold.
  for (let n = 0; n < 10; n++) expect((await send(undefined, { ip: `2001:db8:1:2::${n + 1}` })).status).toBe(200);
  expect((await send(undefined, { ip: '2001:db8:1:2::99' })).status).toBe(429);
  expect((await send(undefined, { ip: '192.0.2.9' })).status).toBe(200);
  expect(ask).toHaveBeenCalledTimes(11);
  expect(used.get('2001:db8:1:2')).toBe(11);
});
