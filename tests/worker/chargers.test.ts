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
  expect(await response.json()).toEqual({ at: LIST_AT, signedIn: false, rows: [charger(1)], off: [] });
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

it.each(['', '{', '[]', JSON.stringify({ ...question, miles: 500 }), JSON.stringify({ ...question, pad: 'x'.repeat(2100) })])('refuses a bad question without asking Dale Drive', async body => {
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

const KEY = 'k'.repeat(43), CODE = 'c'.repeat(43), SECRET = 's'.repeat(43);
const member = (over: Record<string, ((ask: unknown) => Promise<unknown>) | null> = {}) => {
  const { used } = setup(), power = [{ rate: 0.4, unit: 'kWh' }];
  const drive: Record<string, ReturnType<typeof vi.fn>> = Object.fromEntries(Object.entries({ nearby: async (): Promise<unknown> => null, change: async (): Promise<unknown> => ({ ok: true, mine: { power, at: LIST_AT, who: 'someone' } }), signIn: async (): Promise<unknown> => ({ ok: true, key: KEY, who: 'someone' }), signOut: async (): Promise<unknown> => ({ ok: true }), ...over }).map(([name, answer]) => [name, vi.fn(answer ?? (() => { throw new Error(KEY); }))]));
  const limit = async ({ key, delta = 1 }: { key: string; delta?: number }) => { const before = used.get(key) ?? 0; if (before >= minute) return { success: false }; used.set(key, before + delta); return { success: true }; };
  const env = { PUBLIC_READS: { limit }, FEED: untouched(), HISTORY_ARCHIVE: untouched(), ROUTING_GATE: untouched(), CHARGERS: drive } as unknown as Env;
  const send = (what: string, body: unknown, { from = origin as string | null, method = 'POST' } = {}) => createRouter(nyDataset()).fetch(new Request(`${path}/${what}`, { method, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1', ...(from && { origin: from }) }, ...(method === 'POST' && { body: JSON.stringify(body) }) }), env);
  return { drive, send };
};
const typed = { key: KEY, id: 'made-up-1', price: { power: [{ rate: 0.4, unit: 'kWh', hours: ['22:00', '06:00'] }], connect: 0.99 } };

it('passes on a change to the shared list, the named fields only, and gives back what was saved', async () => {
  const { drive, send } = member();
  const response = await send('change', { ...typed, extra: 'x' });
  expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([200, 'no-store', { ok: true, mine: { power: [{ rate: 0.4, unit: 'kWh' }], at: LIST_AT } }]);
  await send('change', { key: KEY, id: 'made-up-1', off: true, price: 0.4 });
  await send('change', { key: KEY, id: 'made-up-1', price: null });
  expect(drive.change!.mock.calls).toEqual([[typed], [{ key: KEY, id: 'made-up-1', off: true }], [{ key: KEY, id: 'made-up-1', price: null }]]);
  expect(drive.nearby).not.toHaveBeenCalled();
});

it('takes the longest price there can be', async () => {
  const { send } = member(), hour = (n: number) => `${String(n).padStart(2, '0')}:00`, parts = Array.from({ length: 6 }, (_, i) => ({ rate: 59.99, unit: 'hour', hours: [hour(i * 2), hour(i * 2 + 1)] }));
  expect((await send('change', { key: KEY, id: 'x'.repeat(80), price: { power: parts, session: parts, connect: 19.99, member: 19.99 }, at: LIST_AT })).status).toBe(200);
});

it('trades a code for a key, and ends one', async () => {
  const { drive, send } = member();
  const response = await send('sign-in', { code: CODE, secret: SECRET, extra: 'x' });
  expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([200, 'no-store', { ok: true, key: KEY }]);
  expect(await (await send('sign-out', { key: KEY })).json()).toEqual({ ok: true });
  expect([drive.signIn!.mock.calls, drive.signOut!.mock.calls]).toEqual([[[{ code: CODE, secret: SECRET }]], [[KEY]]]);
  expect(await (await member({ signIn: async () => ({ ok: false }) }).send('sign-in', { code: CODE, secret: SECRET })).json()).toEqual({ ok: false });
});

it('says when a key is no good, and logs no key, code, secret or place', async () => {
  expect(await (await member({ change: async () => ({ ok: false, why: 'key' }) }).send('change', typed)).json()).toEqual({ ok: false, why: 'key' });
  for (const broken of [null, async () => null]) {
    expect((await member({ change: broken }).send('change', typed)).status).toBe(503);
    expect((await member({ signIn: broken }).send('sign-in', { code: CODE, secret: SECRET })).status).toBe(503);
    expect((await member({ signOut: broken }).send('sign-out', { key: KEY })).status).toBe(503);
  }
  expect(JSON.stringify(logged.map(spy => spy.mock.calls))).not.toMatch(/kkkk|cccc|ssss|made-up/);
});

it('refuses what isn\'t a change or a sign-in, from elsewhere, or too often', async () => {
  const { drive, send } = member();
  for (const [what, body] of [['change', typed], ['sign-in', { code: CODE, secret: SECRET }], ['sign-out', { key: KEY }]] as const) {
    expect((await send(what, body, { from: null })).status).toBe(403);
    expect((await send(what, body, { from: 'https://example.test' })).status).toBe(403);
    expect((await send(what, body, { method: 'GET' })).status).toBe(405);
  }
  const bad = [{ ...typed, key: undefined }, { ...typed, key: 'short' }, { ...typed, id: 5 }, { ...typed, price: 0.4 }, { ...typed, price: undefined }, { ...typed, off: 'yes' }];
  for (const body of bad) expect((await send('change', body)).status, JSON.stringify(body)).toBe(400);
  for (const body of [{}, { code: CODE }, { code: CODE, secret: 5 }]) expect((await send('sign-in', body)).status).toBe(400);
  for (const mock of Object.values(drive)) expect(mock).not.toHaveBeenCalled();
  for (let n = bad.length; n < 10; n++) expect((await send('change', typed)).status).toBe(200);
  expect((await send('change', typed)).status).toBe(429);
  expect((await send('sign-in', { code: CODE, secret: SECRET })).status).toBe(200); // its own count
});
