// Runs public/sw.js against a stand-in network and cache. Tests of real deadlines use fake timers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://jwchr.github.io';
const originalSource = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8');
const source = originalSource.replace('const NETWORK_TIMEOUT_MS = 4000;', 'const NETWORK_TIMEOUT_MS = 30;')
  .replace('const PAGE_GRACE_MS = 800;', 'const PAGE_GRACE_MS = 30;');

interface FakeRequest { url: string; method: string; mode: string; headers?: Headers }
type Key = FakeRequest | string;
type Net = (url: string, init?: RequestInit) => Promise<Response>;
interface FakeEvent { request?: FakeRequest; respondWith: (p: Promise<Response>) => void; waitUntil: (p: Promise<unknown>) => void }

const CACHE_PREFIX = 'arriba-build:/dale/:';
const MAP_CACHE = 'arriba-map:/dale/';
let saved: Map<string, Response>;
let mapCache: Map<string, Response>;
let cacheStorage: Map<string, Map<string, Response>>;
let calls: { url: string; init?: RequestInit | undefined }[];
let net: Net;
let handlers: Record<string, (e: FakeEvent) => void>;
let claimed: boolean;
let skipped: number;
/** Like a browser: by the time the store is open, the page may have read the whole answer. */
let slowStore = false;

const urlOf = (k: Key) => (typeof k === 'string' ? k : k.url);
beforeEach(() => {
  cacheStorage = new Map();
  saved = new Map();
  mapCache = source.includes(`const CACHE = 'arriba-v1';`) ? saved : new Map();
  cacheStorage.set(source.includes(`const CACHE = 'arriba-v1';`) ? 'arriba-v1' : CACHE_PREFIX + 'test-build', saved);
  cacheStorage.set(MAP_CACHE, mapCache);
  calls = [];
  slowStore = false;
  net = () => Promise.reject(new TypeError('offline'));
  registerWorker('test-build');
});

function registerWorker(build: string, scope = '/dale/', files: { all?: string[]; small?: string[] } = {}, workerSource = source) {
  handlers = {};
  claimed = false;
  skipped = 0;
  const match = (cache: Map<string, Response>, k: Key, opts?: { ignoreSearch?: boolean; ignoreVary?: boolean }) => {
    const base = (u: string) => u.split('?')[0];
    const key = opts?.ignoreSearch ? [...cache.keys()].find((s) => base(s) === base(urlOf(k))) : urlOf(k);
    const hit = key ? cache.get(key) : undefined;
    // Like a browser: a copy saved from a plain fetch does not match a page request that carries Origin
    // (a `crossorigin` script or stylesheet) when the server answered `Vary: Origin`.
    const varies = /origin/i.test(hit?.headers.get('vary') ?? '') && typeof k !== 'string' && (k as FakeRequest).mode === 'cors';
    return hit && (!varies || opts?.ignoreVary) ? hit.clone() : undefined;
  };
  const caches = {
    open: async (name: string) => {
      if (slowStore) await new Promise(done => setTimeout(done));
      let cache = cacheStorage.get(name);
      if (!cache) cacheStorage.set(name, cache = new Map());
      const entries = cache;
      return {
        put: async (k: Key, res: Response) => { entries.set(urlOf(k), res); },
        keys: async () => [...entries.keys()],
        delete: async (k: Key) => entries.delete(urlOf(k)),
        match: async (k: Key, opts?: { ignoreSearch?: boolean; ignoreVary?: boolean }) => match(entries, k, opts),
      };
    },
    keys: async () => [...cacheStorage.keys()],
    delete: async (name: string) => cacheStorage.delete(name),
    match: async (k: Key, opts?: { cacheName?: string; ignoreSearch?: boolean; ignoreVary?: boolean }) => {
      const named = opts?.cacheName ? cacheStorage.get(opts.cacheName) : undefined;
      const matches = opts?.cacheName ? (named ? [named] : []) : cacheStorage.values();
      for (const cache of matches) {
        const hit = match(cache, k, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const self = {
    location: { origin: ORIGIN, href: `${ORIGIN}${scope}sw.js` },
    skipWaiting: async () => { skipped++; },
    clients: { claim: async () => { claimed = true; } },
    addEventListener: (type: string, fn: (e: FakeEvent) => void) => { handlers[type] = fn; },
  };
  const fetch = (k: Key, init?: RequestInit) => { calls.push({ url: urlOf(k), init }); return net(urlOf(k), init); };
  const list = (names: string[] = []) => names.map((n) => JSON.stringify(n)).join(',');
  const built = workerSource.replace('__DALE_SW_BUILD__', build)
    .replace('/*__DALE_SW_FILES__*/', list(files.all)).replace('/*__DALE_SW_SMALL__*/', list(files.small));
  new Function('self', 'caches', 'fetch', built)(self, caches, fetch);
}

async function lifecycle(phase: 'install' | 'activate') {
  const kept: Promise<unknown>[] = [];
  handlers[phase]!({ respondWith: () => {}, waitUntil: (p) => { kept.push(p); } });
  await Promise.all(kept);
}

const get = (path: string, mode = 'cors'): FakeRequest => ({ url: `${ORIGIN}${path}`, method: 'GET', mode });
/** Dispatches a fetch event; returns the answer and the promise the worker keeps itself alive for. */
function handle(req: FakeRequest): { res?: Promise<Response>; kept: Promise<unknown>[] } {
  const out: { res?: Promise<Response>; kept: Promise<unknown>[] } = { kept: [] };
  handlers.fetch!({ request: req, respondWith: (p) => { out.res = p; }, waitUntil: (p) => { out.kept.push(p); } });
  return out;
}
const answer = (req: FakeRequest) => handle(req).res!;
const DATA = '/dale/data/corridor.json';

describe('service worker', () => {
  it('runs with a shortened network timeout (the constant the test patches still exists)', () => {
    expect(source).toContain('NETWORK_TIMEOUT_MS = 30;');
  });

  it('answers from the network, revalidating the schedule, and saves a copy with the time it was saved', async () => {
    net = async () => new Response('{"v":2}', { status: 200 });
    const { res, kept } = handle(get(DATA));
    expect(await (await res!).text()).toBe('{"v":2}');
    expect((await res!).headers.get('x-arriba-from-cache')).toBeNull();
    expect(calls[0]?.init).toEqual({ cache: 'no-cache' });
    await Promise.all(kept); // the worker stays alive until the copy is saved
    expect(Number(saved.get(`${ORIGIN}${DATA}`)?.headers.get('x-arriba-saved-at'))).toBeGreaterThan(Date.parse('2026-01-01'));
  });

  it('uses the saved copy, marked as saved, when the network hangs', async () => {
    saved.set(`${ORIGIN}${DATA}`, new Response('{"v":1}', { headers: { 'x-arriba-saved-at': '1793600000000' } }));
    net = () => new Promise(() => {}); // the tunnel: no answer, no error
    const res = await answer(get(DATA));
    expect(await res.text()).toBe('{"v":1}');
    expect(res.headers.get('x-arriba-from-cache')).toBe('1');
    expect(res.headers.get('x-arriba-saved-at')).toBe('1793600000000');
  });

  it('uses the saved copy when the answer starts and then stalls, and waits for the rest when nothing is saved', async () => {
    let finish = () => {};
    net = async () => new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode('{"v":'));
      finish = () => { c.enqueue(new TextEncoder().encode('2}')); c.close(); };
    } }));
    const first = handle(get(DATA));
    const res = await first.res!;
    finish();
    expect(await res.text()).toBe('{"v":2}');
    await Promise.all(first.kept);
    const second = handle(get(DATA)), old = await second.res!;
    expect(old.headers.get('x-arriba-from-cache')).toBe('1');
    expect(await old.text()).toBe('{"v":2}');
    finish();
    await Promise.all(second.kept); // the late answer still replaces the saved copy
    expect(saved.get(`${ORIGIN}${DATA}`)!.headers.get('x-arriba-from-cache')).toBeNull();
  });

  it('keeps waiting for a slow network when nothing is saved (first visit in the tunnel)', async () => {
    net = () => new Promise((r) => setTimeout(() => r(new Response('{"v":3}')), 80));
    const { res, kept } = handle(get(DATA));
    expect(await (await res!).text()).toBe('{"v":3}');
    await Promise.all(kept); // let the save finish here, not in the next test's cache
  });

  it('uses the saved copy when the network fails, and fails when nothing is saved', async () => {
    await expect(answer(get(DATA))).rejects.toThrow();
    saved.set(`${ORIGIN}${DATA}`, new Response('{"v":1}'));
    expect((await answer(get(DATA))).headers.get('x-arriba-from-cache')).toBe('1');
  });

  it('falls back on a server error but passes a 404 through', async () => {
    saved.set(`${ORIGIN}${DATA}`, new Response('{"v":1}'));
    net = async () => new Response('busy', { status: 503 });
    expect((await answer(get(DATA))).headers.get('x-arriba-from-cache')).toBe('1');
    net = async () => new Response('missing', { status: 404 });
    expect((await answer(get(DATA))).status).toBe(404);
  });

  it('saves pages under one address without the query, so every ?now= or ?demo load gets the newest page', async () => {
    const v2 = '<script type="module" src="/dale/assets/index-v2.js"></script>';
    net = async (url) => new Response(url.endsWith('.js') ? 'js' : v2);
    const { kept } = handle(get('/dale/?now=2026-11-04T07:50', 'navigate'));
    await Promise.all(kept);
    expect([...saved.keys()].sort()).toEqual([`${ORIGIN}/dale/`, `${ORIGIN}/dale/assets/index-v2.js`]);
    net = () => Promise.reject(new TypeError('offline'));
    expect(await (await answer(get('/dale/?demo', 'navigate'))).text()).toBe(v2);
    // A data request with a different query is not the same file, so it does not fall back.
    saved.set(`${ORIGIN}${DATA}?x=1`, new Response('{}'));
    await expect(answer(get(DATA))).rejects.toThrow();
  });

  it('uses saved hashed assets without the network, and fetches them once when missing', async () => {
    saved.set(`${ORIGIN}/dale/assets/index-abc.js`, new Response('js'));
    expect(await (await answer(get('/dale/assets/index-abc.js'))).text()).toBe('js');
    expect(calls).toHaveLength(0);
    net = async () => new Response('css');
    const { res, kept } = handle(get('/dale/assets/index-abc.css'));
    expect(await (await res!).text()).toBe('css');
    await Promise.all(kept);
    expect(calls).toEqual([{ url: `${ORIGIN}/dale/assets/index-abc.css`, init: undefined }]);
    expect(saved.has(`${ORIGIN}/dale/assets/index-abc.css`)).toBe(true);
  });

  it('saves each mascot only when requested, then serves it offline without a network request', async () => {
    const bus = '/dale/assets/mascot-1-a1b2c3.webp';
    const sign = '/dale/assets/mascot-2-d4e5f6.webp';
    net = async () => new Response('bus image', { headers: { 'content-type': 'image/webp' } });
    const first = handle(get(bus));
    expect(await (await first.res!).text()).toBe('bus image');
    await Promise.all(first.kept);
    expect([...saved.keys()]).toEqual([`${ORIGIN}${bus}`]);

    net = () => Promise.reject(new TypeError('offline'));
    const offline = await answer(get(bus));
    expect(offline.headers.get('content-type')).toBe('image/webp');
    expect(await offline.text()).toBe('bus image');
    expect(calls.map(({ url }) => url)).toEqual([`${ORIGIN}${bus}`]);
    await expect(answer(get(sign))).rejects.toThrow('offline');
    expect([...saved.keys()]).toEqual([`${ORIGIN}${bus}`]);
  });

  it('saves the page, its assets and the schedule on install, so the app opens offline after the first visit', async () => {
    const files: Record<string, string> = {
      [`${ORIGIN}/dale/`]: '<script type="module" src="/dale/assets/index-abc.js"></script><link rel="stylesheet" href="/dale/assets/index-def.css">',
      [`${ORIGIN}/dale/assets/index-abc.js`]: 'js',
      [`${ORIGIN}/dale/assets/index-def.css`]: 'css',
      [`${ORIGIN}${DATA}`]: '{}',
    };
    net = async (url) => (url in files ? new Response(files[url]) : new Response('no', { status: 404 }));
    await lifecycle('install');
    expect([...saved.keys()].sort()).toEqual(Object.keys(files).sort());
    expect(calls.map(({ url }) => url).sort()).toEqual(Object.keys(files).sort());
  });

  it('saves the road graph on demand and never reuses a different graph version', async () => {
    const old = '/dale/data/roads.dat?v=1-1', updated = '/dale/data/roads.dat?v=2-1';
    const at = (path: string) => ORIGIN + path;
    registerWorker('test-build', '/dale/', { all: ['assets/index-chase.js', 'assets/roads.worker-chase.js'] });
    net = async (url) => new Response(url === at('/dale/') ? '<script src="/dale/assets/index-chase.js"></script>' : 'asset');
    await lifecycle('install');
    expect(calls.map(call => call.url)).not.toEqual(expect.arrayContaining([expect.stringMatching(/roads\.(dat|worker-)/)]));
    net = async () => new Response('old graph');
    const first = handle(get(old));
    expect(await (await first.res!).text()).toBe('old graph');
    await Promise.all(first.kept);
    net = () => Promise.reject(new TypeError('offline'));
    expect(await (await answer(get(old))).text()).toBe('old graph');
    await expect(answer(get(updated))).rejects.toThrow('offline');
  });

  it('opens the saved script offline even when the host answers Vary: Origin and the page asks with crossorigin', async () => {
    saved.set(`${ORIGIN}/dale/assets/index-abc.js`, new Response('js', { headers: { vary: 'Origin' } }));
    expect(await (await answer(get('/dale/assets/index-abc.js', 'cors'))).text()).toBe('js');
  });

  it('changes the shell cache per build, removes older builds and preserves saved map and separate app caches', async () => {
    const old = CACHE_PREFIX + 'test-build', current = CACHE_PREFIX + 'next-build';
    const map = '/dale/map/nj-nyc-20261104.pmtiles';
    const mapKey = `${ORIGIN}${map}?dale-range=${encodeURIComponent('bytes=0-3')}`;
    cacheStorage.set('arriba-v1', new Map([
      [mapKey, new Response('abcd', { headers: { 'x-dale-content-range': 'bytes 0-3/100' } })],
      [`${ORIGIN}/dale/assets/legacy.js`, new Response('legacy js')],
    ]));
    cacheStorage.set('dale-live-schedule-v1', new Map());
    cacheStorage.set('dale-commute-changes-v1', new Map());
    cacheStorage.set('arriba-build:/other/:test-build', new Map());
    registerWorker('next-build');
    net = async url => new Response(url.endsWith('/dale/') ? '<script src="/dale/assets/fresh.js"></script>' : 'new');
    await lifecycle('install');
    expect(cacheStorage.get(current)?.has(`${ORIGIN}/dale/assets/fresh.js`)).toBe(true);
    expect(cacheStorage.has(old)).toBe(true);
    await lifecycle('activate');
    expect(claimed).toBe(true);
    expect(cacheStorage.has(old)).toBe(false);
    expect(cacheStorage.has('arriba-v1')).toBe(false);
    expect(cacheStorage.has('dale-live-schedule-v1')).toBe(true);
    expect(cacheStorage.has('dale-commute-changes-v1')).toBe(true);
    expect(cacheStorage.has('arriba-build:/other/:test-build')).toBe(true);

    net = () => Promise.reject(new TypeError('offline'));
    expect(await (await answer(get('/dale/?demo', 'navigate'))).text()).toContain('fresh.js');
    expect(await (await answer(get('/dale/assets/fresh.js'))).text()).toBe('new');
    expect((await answer(get(DATA))).headers.get('x-arriba-from-cache')).toBe('1');
    const tile = await answer({ ...get(map), headers: new Headers({ range: 'bytes=0-3' }) });
    expect(tile.status).toBe(206);
    expect(await tile.text()).toBe('abcd');
    await expect(answer(get('/dale/assets/legacy.js'))).rejects.toThrow('offline');
  });

  it('leaves the other Dale copy\'s files in the old shared cache, and drops that cache once it is empty', async () => {
    const legacyEntry = (path: string): [string, Response] => [`${ORIGIN}${path}`, new Response(path)];
    const sharedPaths = ['/dale/', '/dale/assets/a.js', '/dale/data/corridor.json', '/dale/map/m.pmtiles?dale-range=x',
      '/dale/ny-now-test/', '/dale/ny-now-test/assets/b.js', '/dale/ny-now-test/map/m.pmtiles?dale-range=y'];
    cacheStorage.set('arriba-v1', new Map(sharedPaths.map(legacyEntry)));
    const page = (scope: string) => async (url: string) => new Response(url.endsWith(scope) ? `<script src="${scope}assets/fresh.js"></script>` : 'new');

    registerWorker('ny-build', '/dale/ny-now-test/');
    net = page('/dale/ny-now-test/');
    await lifecycle('install');
    await lifecycle('activate');
    const left = () => [...(cacheStorage.get('arriba-v1')?.keys() ?? [])].map(u => u.slice(ORIGIN.length)).sort();
    expect(left()).toEqual(['/dale/', '/dale/assets/a.js', '/dale/data/corridor.json', '/dale/map/m.pmtiles?dale-range=x']);
    expect(cacheStorage.get('arriba-map:/dale/ny-now-test/')?.has(`${ORIGIN}/dale/ny-now-test/map/m.pmtiles?dale-range=y`)).toBe(true);

    registerWorker('main-build');
    net = page('/dale/');
    await lifecycle('install');
    await lifecycle('activate');
    expect(cacheStorage.has('arriba-v1')).toBe(false);
    expect(cacheStorage.get(MAP_CACHE)?.has(`${ORIGIN}/dale/map/m.pmtiles?dale-range=x`)).toBe(true);
  });

  it('does not activate an update whose shell download is incomplete', async () => {
    registerWorker('failed-build');
    const old = CACHE_PREFIX + 'test-build';
    cacheStorage.set(old, new Map([[`${ORIGIN}/dale/`, new Response('old page')]]));
    net = async url => url.endsWith('/dale/') ? new Response('<script src="/dale/assets/missing.js"></script>') : new Response('', { status: 503 });
    await expect(lifecycle('install')).rejects.toThrow();
    expect(cacheStorage.has(CACHE_PREFIX + 'failed-build')).toBe(false);
    expect(await cacheStorage.get(old)?.get(`${ORIGIN}/dale/`)?.text()).toBe('old page');
    expect(claimed).toBe(false);
  });

  describe('a deploy while the rider has the old build saved', () => {
    const PAGE = `${ORIGIN}/dale/`;
    const OLD_JS = `${ORIGIN}/dale/assets/index-OLD.js`, NEW_JS = `${ORIGIN}/dale/assets/index-NEW.js`;
    const html = (name: string) => `<script type="module" src="/dale/assets/index-${name}.js"></script>`;
    const never = () => new Promise<Response>(() => {});
    /** The old build is installed and controls the page; the server now has the new build. */
    async function deployed(newScript: () => Promise<Response>) {
      net = async (url) => new Response(url === PAGE ? html('OLD') : url === OLD_JS ? 'OLD APP' : '{}');
      await lifecycle('install');
      net = (url) => url === PAGE ? Promise.resolve(new Response(html('NEW')))
        : url === NEW_JS ? newScript() : Promise.resolve(new Response('gone', { status: 404 }));
    }
    const offline = () => { net = () => Promise.reject(new TypeError('offline')); };
    const open = async () => (await answer(get('/dale/', 'navigate'))).text();

    describe('navigation grace period', () => {
      beforeEach(() => {
        registerWorker('test-build', '/dale/', {}, originalSource);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        saved.set(PAGE, new Response(html('OLD')));
        saved.set(OLD_JS, new Response('OLD APP'));
      });
      afterEach(() => { vi.useRealTimers(); });

      const delayed = (body: string, ms: number) => new Promise<Response>(resolve => {
        setTimeout(() => resolve(new Response(body)), ms);
      });

      it('answers a hanging navigation with the marked saved page at 800 ms', async () => {
        net = never;
        let opened: Response | undefined;
        void answer(get('/dale/', 'navigate')).then((res) => { opened = res; });
        await vi.advanceTimersByTimeAsync(799);
        expect(opened).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(opened?.headers.get('x-arriba-from-cache')).toBe('1');
        expect(await opened?.text()).toBe(html('OLD'));
      });

      it('serves a complete page within 800 ms and saves a page that arrives at 2 seconds in the background', async () => {
        const nextPage = `${ORIGIN}/dale/next.html`;
        saved.set(nextPage, new Response(html('OLD')));
        net = (url) => url === PAGE ? delayed(html('NEW'), 700)
          : url === nextPage ? delayed(html('LATER'), 2_000) : Promise.resolve(new Response('APP'));

        const fast = handle(get('/dale/', 'navigate'));
        const slow = handle(get('/dale/next.html', 'navigate'));
        let fastPage: Response | undefined, slowPage: Response | undefined;
        let slowSaved = false;
        void fast.res!.then((res) => { fastPage = res; });
        void slow.res!.then((res) => { slowPage = res; });
        void Promise.all(slow.kept).then(() => { slowSaved = true; });
        await vi.advanceTimersByTimeAsync(799);
        expect(fastPage?.headers.get('x-arriba-from-cache')).toBeNull();
        expect(await fastPage?.text()).toBe(html('NEW'));
        await Promise.all(fast.kept);
        expect(saved.has(NEW_JS)).toBe(true);
        expect(await saved.get(PAGE)!.clone().text()).toBe(html('NEW'));
        expect(slowPage).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1);
        expect(slowPage?.headers.get('x-arriba-from-cache')).toBe('1');
        expect(await slowPage?.text()).toBe(html('OLD'));
        expect(slowSaved).toBe(false);
        expect(await saved.get(nextPage)!.clone().text()).toBe(html('OLD'));
        await vi.advanceTimersByTimeAsync(1_200);
        await Promise.all(slow.kept);
        expect(saved.has(`${ORIGIN}/dale/assets/index-LATER.js`)).toBe(true);
        expect(await saved.get(nextPage)!.clone().text()).toBe(html('LATER'));
      });

      it('keeps a first visit waiting past 800 ms while a saved address opens', async () => {
        net = (url) => url === NEW_JS ? Promise.resolve(new Response('NEW APP')) : delayed(html('NEW'), 2_000);
        const first = handle(get('/dale/first.html', 'navigate'));
        const repeat = handle(get('/dale/', 'navigate'));
        let firstPage: Response | undefined, repeatPage: Response | undefined;
        void first.res!.then((res) => { firstPage = res; });
        void repeat.res!.then((res) => { repeatPage = res; });
        await vi.advanceTimersByTimeAsync(800);
        expect(firstPage).toBeUndefined();
        expect(repeatPage?.headers.get('x-arriba-from-cache')).toBe('1');
        await vi.advanceTimersByTimeAsync(1_200);
        expect(firstPage?.headers.get('x-arriba-from-cache')).toBeNull();
        expect(await firstPage?.text()).toBe(html('NEW'));
        await Promise.all([...first.kept, ...repeat.kept]);
      });

      it('does not replace the page served at 800 ms with a late page naming no app files', async () => {
        net = () => delayed('<html>Sign in to Wi-Fi</html>', 2_000);
        const { res, kept } = handle(get('/dale/', 'navigate'));
        let opened: Response | undefined;
        void res!.then((page) => { opened = page; });
        await vi.advanceTimersByTimeAsync(800);
        expect(opened?.headers.get('x-arriba-from-cache')).toBe('1');
        expect(await opened?.text()).toBe(html('OLD'));
        await vi.advanceTimersByTimeAsync(1_200);
        await Promise.all(kept);
        expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
      });
    });

    it('on weak signal keeps the saved page, whose script is saved, and still opens offline later', async () => {
      await deployed(never); // the 1 kB page gets through, its script does not
      expect(await open()).toBe(html('OLD'));
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
      offline();
      expect(await open()).toBe(html('OLD'));
      expect(await (await answer(get('/dale/assets/index-OLD.js'))).text()).toBe('OLD APP');
    });

    it('on good signal opens the new page at once and saves it with its script', async () => {
      await deployed(async () => new Response('NEW APP'));
      const { res, kept } = handle(get('/dale/', 'navigate'));
      expect(await (await res!).text()).toBe(html('NEW'));
      expect((await res!).headers.get('x-arriba-from-cache')).toBeNull();
      await Promise.all(kept);
      offline();
      expect(await open()).toBe(html('NEW'));
      expect(await (await answer(get('/dale/assets/index-NEW.js'))).text()).toBe('NEW APP');
    });

    it('swaps in the new page once a slow script has arrived, never before', async () => {
      let arrive!: (r: Response) => void;
      await deployed(() => new Promise((r) => { arrive = r; }));
      const { res, kept } = handle(get('/dale/', 'navigate'));
      expect(await (await res!).text()).toBe(html('OLD'));
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
      arrive(new Response('NEW APP'));
      await Promise.all(kept); // the worker stays alive until the page and its script are saved
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('NEW'));
      expect(saved.has(NEW_JS)).toBe(true);
    });

    // A phone that has not opened Dale since before the move still hands its trips over (D147).
    it('fetches the page that hands trips to the new address, although an older Dale is saved', async () => {
      saved.set(`${ORIGIN}/dale/`, new Response('<script src="/dale/assets/old.js"></script>'));
      net = async () => new Response(readFileSync(join(__dirname, '../../public/bring.html'), 'utf8'));
      const { res, kept } = handle(get('/dale/bring.html', 'navigate'));
      expect(await (await res!).text()).toContain('#dale-move=');
      await Promise.allSettled(kept);
      expect([...saved.keys()]).toEqual([`${ORIGIN}/dale/`]);
    });
    it('keeps the saved page when the new script fails', async () => {
      await deployed(async () => new Response('busy', { status: 503 }));
      const { res, kept } = handle(get('/dale/', 'navigate'));
      expect(await (await res!).text()).toBe(html('OLD'));
      await Promise.all(kept);
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
      expect(saved.has(NEW_JS)).toBe(false);
    });

    it('never saves a page that names none of the app files (a Wi-Fi sign-in page) over the saved one', async () => {
      await deployed(async () => new Response('NEW APP'));
      net = async () => new Response('<html>Sign in to Wi-Fi</html>');
      const { res, kept } = handle(get('/dale/', 'navigate'));
      expect(await (await res!).text()).toBe(html('OLD'));
      await Promise.all(kept);
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
    });

    it('leaves the app\'s own check of the page to the network and never saves it', async () => {
      await deployed(async () => new Response('NEW APP'));
      const { res, kept } = handle(get('/dale/', 'cors')); // the update check's fetch, not a navigation
      expect(res).toBeUndefined();
      await Promise.all(kept);
      expect(await saved.get(PAGE)!.clone().text()).toBe(html('OLD'));
    });

    it('with nothing saved yet, uses the page from the network even if its script is slow', async () => {
      net = (url) => url === PAGE ? Promise.resolve(new Response(html('NEW'))) : never();
      expect(await open()).toBe(html('NEW'));
      expect(saved.has(PAGE)).toBe(false);
    });
  });

  it('lets a waiting update take over only when a page asks', () => {
    const kept: Promise<unknown>[] = [];
    const message = (data: unknown) => (handlers.message as unknown as (e: { data: unknown; waitUntil: (p: Promise<unknown>) => void }) => void)({ data, waitUntil: (p) => { kept.push(p); } });
    message({ type: 'something-else' });
    message(undefined);
    expect(skipped).toBe(0);
    message({ type: 'dale-activate' });
    expect(skipped).toBe(1);
    expect(kept).toHaveLength(1);
  });

  it('saves the small lazy files at install and carries unchanged files over from the old build', async () => {
    const at = (p: string) => `${ORIGIN}/dale/${p}`;
    cacheStorage.set(CACHE_PREFIX + 'test-build', new Map([
      [at('assets/RouteMap-same.js'), new Response('map code')],
      [at('assets/photo-same.webp'), new Response('photo')],
      [at('assets/index-OLD.js'), new Response('old app')],
      [at(''), new Response('old page')],
    ]));
    registerWorker('next-build', '/dale/', {
      all: ['assets/index-NEW.js', 'assets/Stats-new.js', 'assets/RouteMap-same.js', 'assets/photo-same.webp', 'assets/photo-unseen.webp'],
      small: ['assets/Stats-new.js'],
    });
    net = async (url) => new Response(url === at('') ? '<script src="/dale/assets/index-NEW.js"></script>' : 'new');
    await lifecycle('install');
    const current = cacheStorage.get(CACHE_PREFIX + 'next-build')!;
    expect([...current.keys()].sort()).toEqual([at(''), at('assets/Stats-new.js'), at('assets/index-NEW.js'), at('data/corridor.json')].sort());
    const fetched = calls.length;
    await lifecycle('activate');
    expect(calls).toHaveLength(fetched); // carried over, not downloaded again
    expect(await current.get(at('assets/RouteMap-same.js'))!.clone().text()).toBe('map code');
    expect(current.has(at('assets/photo-same.webp'))).toBe(true);
    expect(current.has(at('assets/index-OLD.js'))).toBe(false);
    expect(current.has(at('assets/photo-unseen.webp'))).toBe(false);
    expect(await current.get(at(''))!.clone().text()).toContain('index-NEW.js');
    expect(cacheStorage.has(CACHE_PREFIX + 'test-build')).toBe(false);
  });

  it('leaves other sites and non-GET requests alone', () => {
    expect(handle({ url: 'https://www.njtransit.com/x', method: 'GET', mode: 'cors' }).res).toBeUndefined();
    expect(handle({ url: `${ORIGIN}${DATA}`, method: 'POST', mode: 'cors' }).res).toBeUndefined();
  });

  it('saves each byte range of the map file on its own and answers it offline as a partial response', async () => {
    const MAP = '/dale/map/nj-nyc-20261104.pmtiles';
    const ranged = (range: string) => ({ ...get(MAP), headers: new Headers({ range }) });
    net = async () => new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 0-3/100', 'content-type': 'application/octet-stream' } });
    const first = handle(ranged('bytes=0-3'));
    expect((await first.res!).status).toBe(206);
    await Promise.all(first.kept);
    // Offline now: the same range comes from the saved copy, still as a 206 with its range.
    net = () => Promise.reject(new TypeError('offline'));
    const again = await answer(ranged('bytes=0-3'));
    expect(again.status).toBe(206);
    expect(again.headers.get('content-range')).toBe('bytes 0-3/100');
    expect(await again.text()).toBe('abcd');
    // A range never seen is not invented.
    await expect(answer(ranged('bytes=4-7'))).rejects.toThrow();
  });

  it('saves a piece of the map even when the page reads the answer at once, as a browser does', async () => {
    slowStore = true;
    const MAP = '/dale/map/nj-nyc-20261104.pmtiles', ranged = { ...get(MAP), headers: new Headers({ range: 'bytes=0-3' }) };
    net = async () => new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 0-3/100' } });
    const first = handle(ranged);
    expect(await first.res!.then(res => res.text())).toBe('abcd');
    await Promise.all(first.kept);
    net = () => Promise.reject(new TypeError('offline'));
    expect(await (await answer(ranged)).text()).toBe('abcd');
  });

  it('asks once more, past the browser\'s own store, when a piece of the map fails', async () => {
    const ranged = { ...get('/dale/map/nj-nyc-20261104.pmtiles'), headers: new Headers({ range: 'bytes=0-3' }) };
    net = async (_, init) => { if (init?.cache !== 'reload') throw new TypeError('Failed to fetch'); return new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 0-3/100' } }); };
    expect(await (await answer(ranged)).text()).toBe('abcd');
    net = () => Promise.reject(new TypeError('offline'));
    calls = [];
    await expect(answer({ ...ranged, headers: new Headers({ range: 'bytes=4-7' }) })).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });

  it('does not keep a whole map file, and drops pieces of an older map file once a new one is in use', async () => {
    const OLD = '/dale/map/nj-nyc-20261001.pmtiles';
    const NEW = '/dale/map/nj-nyc-20261104.pmtiles';
    mapCache.set(`${ORIGIN}${OLD}?dale-range=${encodeURIComponent('bytes=0-3')}`, new Response('old'));
    // A server that ignores the range and sends 19 MB: passed through, not saved.
    net = async () => new Response('x', { status: 200, headers: { 'content-length': '19212137' } });
    const whole = handle({ ...get(NEW), headers: new Headers() });
    expect((await whole.res!).status).toBe(200);
    await Promise.all(whole.kept);
    expect([...mapCache.keys()].some((k) => k.includes('20261104'))).toBe(false);
    // A real range from the new file is saved, and the old file's pieces go.
    net = async () => new Response('abcd', { status: 206, headers: { 'content-range': 'bytes 0-3/100' } });
    const part = handle({ ...get(NEW), headers: new Headers({ range: 'bytes=0-3' }) });
    await part.res;
    await Promise.all(part.kept);
    expect([...mapCache.keys()].some((k) => k.includes('20261104'))).toBe(true);
    expect([...mapCache.keys()].some((k) => k.includes('20261001'))).toBe(false);
  });
});
