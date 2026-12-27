import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { takeMovedData } from '../../src/data/addressMove';
import { allowedOrigin, isDaleOrigin } from '../../worker/origins';

function memory(start: Record<string, string> = {}) {
  const items = new Map(Object.entries(start));
  return { items, get length() { return items.size; }, key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); } };
}
const OLD = 'https://jwchr.github.io/', trips = '[{"id":"a","label":"Work"}]';
const sent = (data: unknown) => '#dale-move=' + encodeURIComponent(JSON.stringify(data));

describe('saved trips follow Dale to its new address', () => {
  it('saves trips and settings, over the empty ones a first visit made', () => {
    const store = memory({ 'arriba.settings.v1': '{"lang":"en"}', 'arriba.favorites.v1.g2': '[]' });
    expect(takeMovedData(sent({ 'arriba.favorites.v1.g2': trips, 'arriba.settings.v1': '{"lang":"es"}' }), OLD, store)).toBe(2);
    expect(Object.fromEntries(store.items)).toEqual({ 'arriba.favorites.v1.g2': trips, 'arriba.settings.v1': '{"lang":"es"}' });
  });
  it('never replaces trips saved at the new address', () => {
    const store = memory({ 'arriba.favorites.v1.g2': '[{"id":"b"}]' });
    expect(takeMovedData(sent({ 'arriba.favorites.v1.g2': trips, 'dale.nynow.home': 'x' }), OLD, store)).toBe(1);
    expect(store.getItem('arriba.favorites.v1.g2')).toBe('[{"id":"b"}]');
  });
  it.each([
    ['a link from another site', sent({ 'arriba.favorites.v1.g2': trips }), 'https://example.com/'],
    ['no referrer', sent({ 'arriba.favorites.v1.g2': trips }), ''],
    ['a lookalike address', sent({ 'arriba.favorites.v1.g2': trips }), 'https://jwchr.github.io.example.com/'],
    ['broken text', '#dale-move=%7Bbad', OLD],
    ['a list', sent([trips]), OLD],
    ['another app\'s keys', sent({ token: 'x', 'arriba.favorites.v1.g2': 3 }), OLD],
  ])('ignores %s', (_, hash, referrer) => {
    const store = memory();
    expect(takeMovedData(hash, referrer, store)).toBe(0);
    expect(store.items.size).toBe(0);
  });
  it('gets from the old address\'s page exactly what the new one saves', () => {
    const source = readFileSync(join(__dirname, '../../public/sw.js'), 'utf8');
    const body = source.slice(source.indexOf('function movePage()'), source.indexOf('function networkFirst('));
    const html = runInNewContext(`${body}; movePage().text`, { NEW_ADDRESS: 'https://dale.jeffchristman.com/', Response: class { constructor(readonly text: string) {} } }) as string;
    let opened = '';
    const localStorage = memory({ 'arriba.favorites.v1.g2': '[{"id":"a","label":"50% & <b>é</b>"}]', 'arriba.rideAlerts.v1': 'x', 'arriba.serverClock.v1': '1', other: 'y' });
    runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)![1]!, { localStorage, location: { search: '?demo', replace: (to: string) => { opened = to; } } });
    const url = new URL(opened), store = memory();
    expect(url.origin + url.pathname + url.search).toBe('https://dale.jeffchristman.com/?demo');
    expect(takeMovedData(url.hash, OLD, store)).toBe(1);
    expect(store.getItem('arriba.favorites.v1.g2')).toBe('[{"id":"a","label":"50% & <b>é</b>"}]');
  });
});

it('lets only Dale\'s own addresses use its server', () => {
  for (const origin of ['https://dale.jeffchristman.com', 'https://jwchr.github.io', 'http://dale.jeffchristman.com']) {
    expect(isDaleOrigin(origin)).toBe(true);
    expect(allowedOrigin(origin)).toBe(origin);
  }
  for (const origin of [null, 'http://jwchr.github.io', 'https://jeffchristman.com', 'https://dale.jeffchristman.com.example.com', 'null']) {
    expect(isDaleOrigin(origin)).toBe(false);
    expect(allowedOrigin(origin)).toBe('https://dale.jeffchristman.com');
  }
});
