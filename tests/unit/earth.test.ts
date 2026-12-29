import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEarthTiles, EARTH_ROOT, EARTH_TILES, EarthGate, earthHealth, earthRoot, PASS_LASTS, ROOTS_PER_DAY, ROOTS_PER_MONTH, TILES_PER_MINUTE, type EarthEnv } from '../../worker/earth';
import { RoutingGate } from '../../worker/road-times';

// A made-up key and a stand-in for Google: no test here ever asks the real one.
const GOOGLE_KEY = 'made-up-google-key-000000', SIGN_IN = 'made-up-sign-in-key-0001', OTHER = 'made-up-sign-in-key-0002';
const ORIGIN = 'https://jwchr.github.io', HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.UTC(2027, 0, 15, 12);
const ROOT = { asset: { version: '1.0' }, root: { children: [{ content: { uri: '/v1/3dtiles/datasets/CgA/files/UlRPVEYuYnVs.json?session=CIqh_r-1' } }] } };
const LIST = 'v1/3dtiles/datasets/CgA/files/UlRPVEYuYnVs.json', MODEL = 'v1/3dtiles/datasets/CgA/files/UlRPVEYubm9k.glb';

type Google = (url: string, init: RequestInit) => Promise<Response>;
function setup(google: Google = async () => Response.json(ROOT, { headers: { 'cache-control': 'private, max-age=60' } })) {
  const h = { now: NOW, saved: new Map<string, unknown>(), keys: new Set([SIGN_IN, OTHER]), asked: [] as string[], drive: undefined as unknown, gate: undefined as unknown as RoutingGate,
    storage: { get: async (key: string) => structuredClone(h.saved.get(key)), put: async (key: string, value: unknown) => { h.saved.set(key, structuredClone(value)); }, sync: async () => {} } };
  const fetchImpl = ((url: string, init: RequestInit) => { h.asked.push(String(url)); return google(String(url), init); }) as unknown as typeof fetch;
  const env: EarthEnv = {
    GOOGLE_TILES_KEY: GOOGLE_KEY,
    CHARGERS: { nearby: async ({ key }) => h.drive !== undefined ? h.drive : { at: 1, signedIn: h.keys.has(key ?? ''), rows: [], off: [] }, change: vi.fn(), signIn: vi.fn(), signOut: vi.fn() },
    ROUTING_GATE: { idFromName: name => name, get: id => { expect(id).toBe('earth'); return h.gate; } },
  };
  const restart = () => new RoutingGate({ storage: h.storage }, env, fetchImpl, () => h.now);
  const full = Object.assign(h, { env, gate: restart(), restart, tiles: createEarthTiles(fetchImpl, () => h.now),
    open: (key: unknown = SIGN_IN, init: RequestInit = {}) => earthRoot(new Request('https://dale.test' + EARTH_ROOT, { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ key }), ...init }), env, () => h.now),
    tile: (path: string, query: Record<string, string>, init: RequestInit = {}) => full.tiles(new Request(`https://dale.test${EARTH_TILES}${path}?${new URLSearchParams(query)}`, { headers: { origin: ORIGIN }, ...init }), env),
    pass: async (key = SIGN_IN) => (await (await full.open(key)).json() as { pass: string }).pass });
  return full;
}
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { expect(JSON.stringify(warn.mock.calls)).not.toContain(GOOGLE_KEY); vi.restoreAllMocks(); });

it('opens a scene for someone signed in: Google’s root unchanged, and a pass for three hours', async () => {
  const h = setup(), answer = await h.open();
  expect(answer.status).toBe(200);
  const text = await answer.text(), said = JSON.parse(text);
  expect(said).toEqual({ root: ROOT, until: NOW + PASS_LASTS, pass: expect.any(String) });
  expect(text).not.toContain(GOOGLE_KEY);
  expect(said.pass).not.toContain(SIGN_IN);
  expect(h.asked).toEqual([`https://tile.googleapis.com/v1/3dtiles/root.json?key=${GOOGLE_KEY}`]);
});

it('never asks Google for anyone not signed in, or when it cannot tell', async () => {
  const h = setup();
  for (const key of [null, 7, '', 'short', 'x'.repeat(101), 'made-up-key-nobody-has-0009']) expect((await h.open(key)).status, String(key)).toBe(401);
  for (const body of ['', 'not json', '[]', '{}', 'null', 'x'.repeat(2000)]) expect((await h.open(SIGN_IN, { body })).status, body.slice(0, 9)).toBe(401);
  expect((await h.open(SIGN_IN, { headers: { origin: 'https://elsewhere.test' } })).status).toBe(403);
  expect((await h.open(SIGN_IN, { method: 'GET', body: undefined })).status).toBe(405);
  h.drive = null;
  expect((await h.open()).status).toBe(503);
  h.drive = { signedIn: 'yes' };
  expect((await h.open()).status).toBe(401);
  h.drive = undefined;
  h.keys.delete(SIGN_IN); // signed out
  expect((await h.open()).status).toBe(401);
  expect(h.asked).toEqual([]);
  expect(h.saved.size).toBe(0);
});

it('does nothing at all until the owner has set the key', async () => {
  const h = setup();
  for (const none of [undefined, '', '  ']) {
    h.env.GOOGLE_TILES_KEY = none;
    expect((await h.open()).status).toBe(503);
    expect((await h.tile(MODEL, { session: 'S', pass: 'x' })).status).toBe(503);
  }
  expect(h.asked).toEqual([]);
});

it('sends request 1,000 and never 1,001, through a restart and until the first is over 31 days old', async () => {
  const h = setup(), first = NOW - 30 * DAY;
  h.saved.set('earth-roots', Array.from({ length: ROOTS_PER_MONTH - 1 }, (_, n) => first + n));
  expect((await h.open()).status).toBe(200);
  expect(h.asked).toHaveLength(1);
  for (const again of [() => {}, () => { h.gate = h.restart(); }, () => { h.now = first + 31 * DAY; }]) {
    again();
    const refused = await h.open();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: 'earth_month' });
  }
  expect(h.asked).toHaveLength(1);
  h.now = first + 31 * DAY + 60_000; // the first one, and only that one, has left the count
  expect((await h.open()).status).toBe(200);
  expect((await h.open()).status).toBe(429);
  expect(h.asked).toHaveLength(2);
});

it('lets one of two at the same moment have the last request', async () => {
  const h = setup();
  h.saved.set('earth-roots', Array.from({ length: ROOTS_PER_MONTH - 1 }, (_, n) => NOW - 20 * DAY + n));
  const { get } = h.storage;
  h.storage.get = async key => { const saved = await get(key); await new Promise(resolve => setTimeout(resolve, 20)); return saved; }; // slow enough for both to read the same count
  const both = await Promise.all([h.open(SIGN_IN), h.open(OTHER)]);
  expect(both.map(answer => answer.status).sort()).toEqual([200, 429]);
  expect(h.asked).toHaveLength(1);
});

it('stops a bad day at 32, and opens again when the day is over', async () => {
  const h = setup();
  for (let n = 0; n < ROOTS_PER_DAY; n++) expect((await h.open()).status).toBe(200);
  const refused = await h.open();
  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ error: 'earth_day' });
  expect(h.asked).toHaveLength(ROOTS_PER_DAY);
  expect(await earthHealth(h.env)).toEqual({ month: 32, day: 32 });
  h.now += DAY + 5000;
  expect((await h.open()).status).toBe(200);
});

it('counts before it sends, and keeps the count of a request that failed', async () => {
  let atSend: unknown;
  const h = setup(async () => { atSend = h.saved.get('earth-roots'); throw new Error(`no route to https://tile.googleapis.com/?key=${GOOGLE_KEY}`); });
  const answer = await h.open();
  expect(atSend).toEqual([NOW + 5000]);
  expect(answer.status).toBe(502);
  expect(await answer.text()).not.toContain(GOOGLE_KEY);
  expect(h.saved.get('earth-roots')).toEqual([NOW + 5000]);
});

it('counts a request from the latest moment it could go out, and drops one whose count was saved too slowly', async () => {
  const h = setup();
  h.storage.sync = async () => { h.now += 4000; }; // Google sees each one 4 seconds after it was asked for
  for (let n = 0; n < ROOTS_PER_DAY; n++) { expect((await h.open()).status).toBe(200); if (!n) h.storage.sync = async () => {}; }
  h.now = NOW + DAY + 3999; // still inside a day of the first one Google saw
  expect((await h.open()).status).toBe(429);
  expect(h.asked).toHaveLength(ROOTS_PER_DAY);
  const slow = setup();
  slow.storage.sync = async () => { slow.now += 5001; };
  expect((await slow.open()).status).toBe(503);
  expect(slow.asked).toEqual([]);
  expect(slow.saved.get('earth-roots')).toHaveLength(1);
});

it('refuses when the count cannot be read, saved or trusted', async () => {
  for (const broken of [{ get: async () => { throw new Error('storage'); } }, { put: async () => { throw new Error('storage'); } }, { sync: async () => { throw new Error('storage'); } },
    { get: async () => 'many' }, { get: async () => [NOW, null] }]) {
    const h = setup();
    Object.assign(h.storage, broken);
    expect((await h.open()).status).toBe(503);
    expect(h.asked).toEqual([]);
  }
  const h = setup();
  Object.assign(h.storage, { get: async () => 'many' });
  expect(await earthHealth(h.env)).toEqual({ unavailable: true });
});

it('lets one person open one scene at a time', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const h = setup(async () => { await held; return Response.json(ROOT); });
  const first = h.open();
  await vi.waitFor(() => expect(h.asked).toHaveLength(1));
  expect(await (await h.open()).json()).toEqual({ error: 'earth_busy' });
  expect(h.asked).toHaveLength(1);
  release();
  expect((await first).status).toBe(200);
  expect((await h.open()).status).toBe(200);
});

it('repeats nothing Google says when it refuses, redirects or answers with something else', async () => {
  for (const said of [() => new Response(`API key ${GOOGLE_KEY} not valid`, { status: 403 }), () => new Response(null, { status: 302, headers: { location: `https://elsewhere.test/?key=${GOOGLE_KEY}` } }),
    () => new Response('<html>'), () => Response.json({ nothing: true }), () => Response.json({ root: { uri: `x?key=${GOOGLE_KEY}` } }), () => new Response('x'.repeat(1024 * 1024 + 1))]) {
    const h = setup(async () => said()), answer = await h.open();
    expect(answer.status).toBe(502);
    expect(JSON.stringify([...answer.headers]) + await answer.text()).not.toContain(GOOGLE_KEY);
    expect(h.asked).toHaveLength(1);
  }
});

it('passes a tile through with the key added on the way out only, and Google’s cache rules unchanged', async () => {
  const rules = 'private, max-age=3600, stale-while-revalidate=60', bytes = new Uint8Array([103, 108, 84, 70]);
  let sent: RequestInit | undefined;
  const h = setup(async (url, init) => { sent = init; return url.includes('/root.json') ? Response.json(ROOT) : new Response(url.includes('.glb') ? bytes : '{"root":{}}', { headers: { 'cache-control': rules, etag: '"a"', 'set-cookie': 'x=1', 'x-key': GOOGLE_KEY } }); });
  const pass = await h.pass(), tile = await h.tile(MODEL, { session: 'CIqh_r-1', pass });
  expect(tile.status).toBe(200);
  expect(new Uint8Array(await tile.arrayBuffer())).toEqual(bytes);
  expect(h.asked.at(-1)).toBe(`https://tile.googleapis.com/${MODEL}?session=CIqh_r-1&key=${GOOGLE_KEY}`);
  expect(sent).toMatchObject({ redirect: 'manual', cache: 'no-store' });
  expect(Object.fromEntries(tile.headers)).toEqual({ 'access-control-allow-origin': ORIGIN, vary: 'Origin', 'x-content-type-options': 'nosniff', 'cache-control': rules, etag: '"a"', 'content-type': 'model/gltf-binary' });
  const list = await h.tile(LIST, { session: 'CIqh_r-1', pass });
  expect(list.headers.get('content-type')).toBe('application/json');
  expect(await list.text()).toBe('{"root":{}}');
  expect(h.saved.get('earth-roots')).toHaveLength(1); // tiles are free and never counted
});

it('answers "not changed" when Google does', async () => {
  const h = setup(async (url, init) => url.includes('/root.json') ? Response.json(ROOT) : new Response(null, { status: (init.headers as Record<string, string> | undefined)?.['if-none-match'] === '"a"' ? 304 : 500 }));
  const answer = await h.tile(MODEL, { session: 'S', pass: await h.pass() }, { headers: { origin: ORIGIN, 'if-none-match': '"a"' } });
  expect(answer.status).toBe(304);
});

it('refuses the billed root address in every spelling, and every address that is not a tile', async () => {
  const h = setup(), pass = await h.pass(), files = 'v1/3dtiles/datasets/CgA/files/';
  h.asked.length = 0;
  for (const path of ['v1/3dtiles/root.json', 'V1/3DTILES/ROOT.JSON', '/v1/3dtiles/root.json', 'v1//3dtiles//root.json', 'v1/3dtiles/%72oot.json', 'v1%2F3dtiles%2Froot.json', 'v1/3dtiles/root.json/', 'v1/3dtiles/root.json;x',
    'v1/3dtiles/datasets/../root.json', 'v1/3dtiles/datasets/%2e%2e/root.json', `${files}..%2F..%2F..%2F..%2Froot.json`, `${files}%252e%252e/root.json`, `${files}..%5c..%5croot.json`, `${files}a.json/../../../../root.json`,
    'v1/2dtiles/1/1/1', 'v1/createSession', `${files}a.png`, `${files}a.glb.exe`, `${files}a%00.glb`, `${files}a.glb%0a`, 'https://elsewhere.test/a.glb', '//elsewhere.test/a.glb', '', '@elsewhere.test/a.glb'])
    expect((await h.tile(path, { session: 'S', pass })).status, path).toBe(400);
  for (const query of [{ pass }, { session: '', pass }, { session: 'a&b', pass }, { session: 'S', pass, key: 'mine' }, { session: 'S' }] as Record<string, string>[]) expect((await h.tile(MODEL, query)).status, JSON.stringify(query)).toBe(400);
  expect((await h.tiles(new Request(`https://dale.test${EARTH_TILES}${MODEL}?session=S&session=T&pass=${pass}`, { headers: { origin: ORIGIN } }), h.env)).status).toBe(400);
  expect((await h.tile(MODEL, { session: 'S', pass }, { method: 'POST' })).status).toBe(405);
  expect((await h.tile(MODEL, { session: 'S', pass }, { headers: { origin: 'https://elsewhere.test' } })).status).toBe(403);
  expect((await h.tile(MODEL, { session: 'S', pass }, { headers: {} })).status).toBe(403);
  expect(h.asked).toEqual([]);
});

it('takes no pass that is made up, changed, someone else’s time or over', async () => {
  const h = setup(), pass = await h.pass(), [person, until, proof] = pass.split('.') as [string, string, string];
  h.asked.length = 0;
  for (const wrong of ['x', SIGN_IN, `${person}.${Number(until) + 1}.${proof}`, `${'A'.repeat(43)}.${until}.${proof}`, `${person}.${until}.${'A'.repeat(43)}`, `${person}.${until}.`, `${pass}x`])
    expect((await h.tile(MODEL, { session: 'S', pass: wrong })).status, wrong).toBe(401);
  h.now = NOW + PASS_LASTS;
  expect((await h.tile(MODEL, { session: 'S', pass })).status).toBe(401);
  expect(h.asked).toEqual([]);
  h.now -= 1;
  expect((await h.tile(MODEL, { session: 'S', pass })).status).toBe(200);
});

it('hides Google’s own words when a tile fails, and marks the refusal as not to be kept', async () => {
  for (const [said, status] of [[() => new Response(`bad key ${GOOGLE_KEY}`, { status: 403 }), 403], [() => new Response(GOOGLE_KEY, { status: 500 }), 502], [() => new Response(null, { status: 301, headers: { location: `/?key=${GOOGLE_KEY}` } }), 502],
    [() => new Response(`{"uri":"x?key=${GOOGLE_KEY}"}`, { headers: { 'cache-control': 'max-age=60', etag: '"a"' } }), 502], [() => { throw new Error(GOOGLE_KEY); }, 502]] as [() => Response, number][]) {
    const h = setup(async url => url.includes('/root.json') ? Response.json(ROOT) : said());
    const answer = await h.tile(LIST, { session: 'S', pass: await h.pass() });
    expect(answer.status).toBe(status);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify([...answer.headers]) + await answer.text()).not.toContain(GOOGLE_KEY);
  }
});

it('gives each person their own limit of tiles a minute', async () => {
  const h = setup(), mine = await h.pass(), theirs = await h.pass(OTHER), ask = async (pass: string) => (await h.tile(MODEL, { session: 'S', pass })).status;
  for (let n = 0; n < TILES_PER_MINUTE; n++) if (await ask(mine) !== 200) throw new Error(`refused at ${n}`);
  expect(await ask(mine)).toBe(429);
  expect(await ask(theirs)).toBe(200);
  h.now += 60_000;
  expect(await ask(mine)).toBe(200);
});

it('keeps road times and Google’s count apart in the object they share', () => {
  expect(EarthGate.owns(new Request('https://routing-gate.internal/earth/root'))).toBe(true);
  for (const path of ['/', '/health']) expect(EarthGate.owns(new Request('https://routing-gate.internal' + path))).toBe(false);
});
