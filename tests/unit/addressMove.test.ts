import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answers, bringTrips, BRING, moveOn, NEW, OLD, start, takeMoved, type Page } from '../../src/data/addressMove';

const TRIPS = 'arriba.favorites.v1.g2', SETTINGS = 'arriba.settings.v1', HISTORY = 'arriba.history.v1', STATE = 'dale.move.v1';
const N = '0b54a1de-0000-4000-8000-000000000001';
const trip = (id: string, label = id) => ({ id, label, fromStopId: '1', toStopId: '2', routeIds: [] });
const text = (...items: unknown[]) => JSON.stringify(items);
function memory(start: Record<string, string> = {}, full: (name: string) => boolean = () => false) {
  const items = new Map(Object.entries(start));
  return { items, getItem: (name: string) => items.get(name) ?? null, setItem: (name: string, value: string) => { if (full(name)) throw new Error('full'); items.set(name, value); },
    removeItem: (name: string) => { items.delete(name); } };
}
const asked = (start: Record<string, string> = {}) => memory({ [STATE]: JSON.stringify({ tries: 1, number: N }), ...start });
const sent = (data: unknown, number = N) => `#dale-move=${number}.${encodeURIComponent(JSON.stringify(data))}`;
const done = (store: ReturnType<typeof memory>) => store.getItem(STATE) === '{"done":true}';
/** Runs the real page of the old address. */
function bring(saved: Record<string, string>, hash = `#${N}`): URL {
  const script = /<script>([\s\S]*)<\/script>/.exec(readFileSync(join(__dirname, '../../public/bring.html'), 'utf8'))![1]!;
  let went = '';
  runInNewContext(script, { localStorage: memory(saved), location: { hash, replace: (url: string) => { went = url; } } });
  return new URL(went);
}
function page(over: Partial<Page> = {}) {
  const went: string[] = [], cleared = vi.fn();
  return { went, cleared, page: { origin: NEW, search: '', hash: '', icon: false, store: memory(), sendOn: false, shown: async () => {}, answers: async () => true, number: () => N, clearHash: cleared, go: (url: string) => { went.push(url); }, ...over } satisfies Page };
}

describe('trips from the old address', () => {
  it('arrive whole, settings and filters with them', () => {
    const saved = { [TRIPS]: text(trip('a', '50% & <b>é</b> "home" #1')), [SETTINGS]: '{"count":5}', 'arriba.backups.v1': text({ id: 'p1', plan: '167' }), [HISTORY]: text({ id: 'r1' }), 'dale.charge.v1': '{"limit":15}', 'arriba.penn-guide.v1': '{"walks":{"anderson":9}}' };
    const url = bring(saved), store = asked();
    expect(url.origin + url.pathname + url.search).toBe(`${NEW}/`);
    expect(takeMoved(url.hash, store)).toBe('saved');
    expect(Object.fromEntries(store.items)).toEqual({ ...saved, [STATE]: '{"done":true}' });
  });
  it('leaves the sign-in, stop alerts, clock check, saved home and other apps behind', () => {
    const url = bring({ 'dale.charge.key.v1': 'k', 'dale.charge.secret.v1': 's', 'arriba.rideAlerts.v1': 'x', 'arriba.serverClock.v1': '1', 'dale.nynow.home': '{}', other: 'y' });
    expect(url.hash).toBe(sent({}));
  });
  it('sends every trip and leaves a history too long behind', () => {
    const url = bring({ [HISTORY]: text('x'.repeat(200_000)), [TRIPS]: text(trip('a')) }), store = asked();
    expect(takeMoved(url.hash, store)).toBe('saved');
    expect([...store.items.keys()].sort()).toEqual([TRIPS, STATE]);
  });
  it('takes the most the old address can send, quotes and all', () => {
    const long = text(trip('a', '"'.repeat(99_000))), store = asked();
    expect(long.length).toBeLessThan(200_000);
    expect(takeMoved(bring({ [TRIPS]: long }).hash, store)).toBe('saved');
    expect(store.getItem(TRIPS)).toBe(long);
  });
  it('join what was saved here between two tries, and change nothing of it', () => {
    const store = asked({ [TRIPS]: text(trip('b'), trip('c', 'mine')), [SETTINGS]: '{"count":3}', [HISTORY]: text({ id: 'new' }) });
    expect(takeMoved(sent({ [TRIPS]: text(trip('a'), trip('c', 'old')), [SETTINGS]: '{"count":5}', [HISTORY]: text({ id: 'old' }, { session: 's', reportedAt: 1 }) }), store)).toBe('saved');
    expect(store.getItem(TRIPS)).toBe(text(trip('b'), trip('c', 'mine'), trip('a')));
    expect(store.getItem(SETTINGS)).toBe('{"count":3}');
    expect(store.getItem(HISTORY)).toBe(text({ id: 'old' }, { session: 's', reportedAt: 1 }, { id: 'new' }));
  });
  it('replace nothing when the old address has none, or damaged ones', () => {
    for (const value of ['[]', '{"a":1}', 'null', '[broken']) {
      const store = asked({ [TRIPS]: text(trip('b')) });
      expect(takeMoved(sent({ [TRIPS]: value }), store)).toBe('saved');
      expect(store.getItem(TRIPS)).toBe(text(trip('b')));
    }
  });
  it('replace a damaged list here', () => {
    const store = asked({ [TRIPS]: '{broken' });
    expect(takeMoved(sent({ [TRIPS]: text(trip('a')) }), store)).toBe('saved');
    expect(store.getItem(TRIPS)).toBe(text(trip('a')));
  });
  it.each([
    ['another number', sent({ [TRIPS]: text(trip('x')) }, N.replace('1', '2'))],
    ['no number', `#dale-move=.${encodeURIComponent('{}')}`],
    ['broken text', `#dale-move=${N}.%7Bbad`], ['a broken escape', `#dale-move=${N}.%E0%A4%A`], ['a list', sent([text(trip('x'))])], ['nothing', sent(null)],
    ['far too much', sent({ [TRIPS]: 'x'.repeat(500_000) })],
  ])('%s is ignored', (_, hash) => {
    const store = asked({ [TRIPS]: text(trip('b')) });
    expect(takeMoved(hash, store)).toBe('refused');
    expect(store.getItem(TRIPS)).toBe(text(trip('b')));
    expect(done(store)).toBe(false);
  });
  it('are not taken when Dale never asked, or has them already', () => {
    for (const state of ['{}', '{"done":true}', 'broken', 'null']) {
      const store = memory({ [STATE]: state });
      expect(takeMoved(sent({ [TRIPS]: text(trip('x')) }), store)).toBe('refused');
      expect(store.getItem(TRIPS)).toBeNull();
    }
  });
  it('other names and values that are not text are left out', () => {
    const store = asked();
    expect(takeMoved(sent({ 'dale.charge.key.v1': 'k', other: 'x', [SETTINGS]: 3, [TRIPS]: [trip('a')] }), store)).toBe('saved');
    expect([...store.items.keys()]).toEqual([STATE]);
  });
  it('are asked for again when the phone would not keep one', () => {
    const items = asked(), store = { ...items, setItem: (name: string, value: string) => { if (name === TRIPS) throw new Error('full'); items.setItem(name, value); } };
    expect(takeMoved(sent({ [TRIPS]: text(trip('a')) }), store)).toBe('full');
    expect(done(items)).toBe(false);
  });
});

describe('opening the new address', () => {
  it('asks the old one once it answers, and starts with the trips on the way back', async () => {
    const store = memory(), first = page({ store });
    expect(await bringTrips(first.page)).toBe(true);
    expect(first.went).toEqual([`${BRING}#${N}`]);
    const back = page({ store, hash: bring({ [TRIPS]: text(trip('a')) }, new URL(first.went[0]!).hash).hash });
    expect(await bringTrips(back.page)).toBe(false);
    expect(back.cleared).toHaveBeenCalledOnce();
    expect(store.getItem(TRIPS)).toBe(text(trip('a')));
    const later = page({ store });
    expect(await bringTrips(later.page)).toBe(false);
    expect(later.went).toEqual([]);
  });
  it('starts when the old address does not answer, and asks the next time without counting it', async () => {
    const store = memory();
    for (let i = 0; i < 5; i++) expect(await bringTrips(page({ store, answers: async () => false }).page)).toBe(false);
    expect(await bringTrips(page({ store }).page)).toBe(true);
  });
  it('spends no try on a page Chrome opens ahead of time', async () => {
    let seen = () => {};
    const store = memory(), one = page({ store, shown: () => new Promise<void>(done => { seen = done; }) }), going = bringTrips(one.page);
    await new Promise(done => setTimeout(done));
    expect([one.went, store.getItem(STATE)]).toEqual([[], null]);
    seen();
    expect(await going).toBe(true);
  });
  it('gives up after three trips that brought nothing', async () => {
    const store = memory(), tried = [];
    for (let i = 0; i < 5; i++) tried.push(await bringTrips(page({ store }).page));
    expect(tried).toEqual([true, true, true, false, false]);
  });
  it('does not ask again in the same breath when what came was no good', async () => {
    const store = asked(), one = page({ store, hash: '#dale-move=bad.' });
    expect(await bringTrips(one.page)).toBe(false);
    expect([one.went, one.cleared.mock.calls.length]).toEqual([[], 1]);
  });
  it('keeps what came in the address while the phone cannot save it, for the next load', async () => {
    let noRoom = true;
    const store = asked(), tight = { ...store, setItem: (name: string, value: string) => { if (noRoom && name === TRIPS) throw new Error('full'); store.setItem(name, value); } };
    const one = page({ store: tight, hash: sent({ [TRIPS]: text(trip('a')) }) });
    await bringTrips(one.page);
    expect(one.cleared).not.toHaveBeenCalled();
    noRoom = false;
    await bringTrips(one.page);
    expect(one.cleared).toHaveBeenCalledOnce();
    expect([store.getItem(TRIPS), done(store)]).toEqual([text(trip('a')), true]);
  });
  it('stays when another tab brought them while this one waited', async () => {
    const store = memory(), one = page({ store, answers: async () => { store.setItem(STATE, '{"done":true}'); return true; } });
    expect(await bringTrips(one.page)).toBe(false);
    expect([one.went, done(store)]).toEqual([[], true]);
  });
  it.each<[string, Partial<Page>]>([
    ['where nothing can be saved', { store: memory({}, () => true) }], ['with storage blocked', { store: undefined }], ['from an icon', { icon: true }],
    ['on the way back from the Charge sign-in', { hash: '#charge-code=x' }], ['at the old address', { origin: OLD }], ['on a laptop', { origin: 'http://localhost:5173' }],
  ])('never asks %s', async (_, over) => {
    const one = page(over);
    expect(await bringTrips(one.page)).toBe(false);
    expect(one.went).toEqual([]);
  });
});

describe('opening the old address', () => {
  const old = (over: Partial<Page> = {}) => page({ origin: OLD, sendOn: true, ...over });
  it('sends a browser tab on', async () => {
    for (const search of ['', '?go=1']) { const one = old({ search }); await moveOn(one.page, () => true); expect(one.went).toEqual([`${NEW}/`]); }
  });
  it('stays while a ride is locked there, and goes once it is over', async () => {
    const lock = (phase: string, arrivesEnd: number) => JSON.stringify({ v: 1, session: { id: 'r', phase }, dep: { arrivesEnd } }), soon = Date.now() + 1_800_000;
    for (const [value, stays] of [[lock('riding', soon), true], [lock('left', soon), false], [lock('riding', soon - 24 * 3_600_000), false], ['broken', false]] as const) {
      for (const key of ['arriba.lock.v1', 'arriba.lock.v1.g2']) {
        const one = old({ store: memory({ [key]: value }) });
        await moveOn(one.page, () => true);
        expect(one.went.length).toBe(stays ? 0 : 1);
      }
    }
  });
  it('stays when another tab locks a ride while this one waits', async () => {
    const store = memory(), ride = JSON.stringify({ v: 1, session: { id: 'r', phase: 'riding' }, dep: { arrivesEnd: Date.now() + 1_800_000 } });
    const one = old({ store, answers: async () => { store.setItem('arriba.lock.v1', ride); return true; } });
    await moveOn(one.page, () => true);
    expect(one.went).toEqual([]);
  });
  it.each<[string, Partial<Page>, boolean]>([
    ['before the switch', { sendOn: false }, true], ['from an icon', { icon: true }, true], ['when the new address does not answer', { answers: async () => false }, true],
    ['on the way back from the Charge sign-in', { hash: '#charge-code=x' }, true], ['once the rider has touched it', {}, false], ['at the new address', { origin: NEW }, true],
  ])('stays there %s', async (_, over, untouched) => {
    const one = old(over);
    await moveOn(one.page, () => untouched);
    expect(one.went).toEqual([]);
  });
});

it('takes a forward, an error and silence for no answer', async () => {
  const seen = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('ok'));
  expect(await answers(BRING, 1000, seen as unknown as typeof fetch)).toBe(true);
  expect(seen.mock.calls[0]![1]).toMatchObject({ redirect: 'error', cache: 'no-store', credentials: 'omit' });
  expect(await answers(BRING, 1000, async () => new Response('', { status: 404 }))).toBe(false);
  expect(await answers(BRING, 1000, async () => { throw new TypeError('offline'); })).toBe(false);
  expect(await answers(BRING, 20, (_url, init) => new Promise((_, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason))))).toBe(false);
});

describe('the start of the app', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('goes on although something the hand-over needs is missing or broken', async () => {
    for (const origin of [NEW, OLD]) {
      vi.stubGlobal('location', { origin, search: '', hash: '', pathname: '/' });
      vi.stubGlobal('matchMedia', () => { throw new Error('not here'); });
      await expect(start()).resolves.toBeUndefined();
    }
  });
});
