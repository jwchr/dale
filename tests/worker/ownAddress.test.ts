import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowedOrigin, isDaleOrigin } from '../../worker/origins';
import { isOwnAddress, ownAddress } from '../../worker/own-address';
import { createRouter } from '../../worker/service';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const HOME = 'https://dale.jeffchristman.com';
/** What GitHub was asked, and the answer the rider gets. */
async function open(path: string, init: RequestInit = {}, github: () => Response | Promise<Response> = () => new Response('file')) {
  const asked = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) => github());
  const answer = await ownAddress(new Request(new URL(path, HOME), init), asked as unknown as typeof fetch);
  const [url, sent] = asked.mock.calls[0] ?? [];
  return { answer, asked, url: url?.toString(), sent, headers: Object.fromEntries(new Headers(sent?.headers)) };
}

describe('dale.jeffchristman.com', () => {
  it('is the only name served this way', () => {
    expect(isOwnAddress(new URL(HOME + '/v1/buses'))).toBe(true);
    for (const other of ['https://dale-live.test.workers.dev/', 'https://jeffchristman.com/', 'https://dale.jeffchristman.com.example.com/']) expect(isOwnAddress(new URL(other))).toBe(false);
  });
  it.each([['/', ''], ['/assets/index-abc.js', 'assets/index-abc.js'], ['/data/roads.dat?v=1-2', 'data/roads.dat?v=1-2'], ['/map/fonts/Noto%20Sans%20Regular/0-255.pbf', 'map/fonts/Noto%20Sans%20Regular/0-255.pbf'],
    ['//example.com/x', '/example.com/x'], ['/v1/buses', 'v1/buses'], ['/../../other/', 'other/'], ['/%2e%2e/other/', 'other/']])('%s is that file of the published copy', async (path, file) => {
    expect((await open(HOME + path)).url).toBe('https://jwchr.github.io/dale/' + file);
  });
  it.each(['/..%2fother/', '/a/%2e%2e%2fother', '/..%5cother'])('%s asks GitHub nothing', async path => {
    const { answer, asked } = await open(path);
    expect(answer.status).toBe(404);
    expect(asked).not.toHaveBeenCalled();
  });
  it('tells GitHub nothing about the rider', async () => {
    const { headers, sent } = await open('/', { headers: { cookie: 'a=b', referer: 'https://example.com/', 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7', 'user-agent': 'phone', authorization: 'x', accept: 'text/html' } });
    expect(headers).toEqual({ accept: 'text/html' });
    expect(sent).toMatchObject({ method: 'GET', redirect: 'manual', cache: 'no-store' });
  });
  it('keeps only files named after what is in them', async () => {
    expect((await open('/assets/index-abc.js')).sent).not.toHaveProperty('cache');
    expect((await open('/sw.js')).sent).toHaveProperty('cache', 'no-store');
  });
  it('passes on part of a file, "not changed" and a missing file', async () => {
    const part = await open('/map/nj.pmtiles', { headers: { range: 'bytes=0-3', 'if-range': '"a"' } }, () => new Response('part', { status: 206, headers: { 'content-range': 'bytes 0-3/9', etag: '"a"' } }));
    expect(part.headers).toEqual({ range: 'bytes=0-3', 'if-range': '"a"' });
    expect([part.answer.status, part.answer.headers.get('content-range'), await part.answer.text()]).toEqual([206, 'bytes 0-3/9', 'part']);
    const same = await open('/', { headers: { 'if-none-match': '"a"' } }, () => new Response(null, { status: 304, headers: { etag: '"a"' } }));
    expect([same.headers['if-none-match'], same.answer.status, same.answer.headers.get('etag')]).toEqual(['"a"', 304, '"a"']);
    expect((await open('/nothing', {}, () => new Response('none', { status: 404 }))).answer.status).toBe(404);
  });
  it('answers a question about a file without the file', async () => {
    const { sent, answer } = await open('/', { method: 'HEAD' }, () => new Response(null));
    expect([sent?.method, answer.status]).toEqual(['HEAD', 200]);
  });
  it('sends no cookie to the rider', async () => {
    expect((await open('/', {}, () => new Response('x', { headers: { 'set-cookie': 'a=b' } }))).answer.headers.has('set-cookie')).toBe(false);
  });
  // Seen Jan 2, 2027 on the first day at this address: Cloudflare put its visitor counter into the page.
  it.each([['max-age=600', 'public, max-age=600, no-transform'], [null, 'public, no-transform'], ['private, max-age=0', 'private, max-age=0, no-transform'],
    ['no-store', 'no-store, no-transform'], ['Public, No-Transform, max-age=600', 'Public, No-Transform, max-age=600'], ['max-age=600, no-transform', 'public, max-age=600, no-transform']])(
    'tells Cloudflare to add nothing to a page GitHub marked %s', async (from, to) => {
      const page = () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8', ...(from !== null && { 'cache-control': from }) } });
      expect((await open('/', {}, page)).answer.headers.get('cache-control')).toBe(to);
      expect((await open('/bring.html', { method: 'HEAD' }, page)).answer.headers.get('cache-control')).toBe(to);
    });
  it('leaves every other file to be compressed on its way: only a page is marked', async () => {
    for (const [path, type] of [['/assets/index-abc.js', 'application/javascript; charset=utf-8'], ['/data/corridor.json', 'application/json'], ['/manifest.webmanifest', 'application/manifest+json'], ['/x.txt', 'text/plain'], ['/map/nj.pmtiles', null]] as const) {
      const file = () => new Response('file', { headers: { 'cache-control': 'max-age=600', ...(type && { 'content-type': type }) } });
      expect((await open(path, {}, file)).answer.headers.get('cache-control')).toBe('max-age=600');
    }
    // "Not changed" has no page in it, and a refusal of Dale's own is never kept.
    expect((await open('/', {}, () => new Response(null, { status: 304, headers: { 'cache-control': 'max-age=600' } }))).answer.headers.get('cache-control')).toBe('max-age=600');
    expect((await open('/', { method: 'POST' })).answer.headers.get('cache-control')).toBe('no-store');
  });
  it('names itself in a forward to one of its own folders', async () => {
    const { answer } = await open('/data', {}, () => new Response(null, { status: 301, headers: { location: 'https://jwchr.github.io/dale/data/?a=1' } }));
    expect([answer.status, answer.headers.get('location')]).toEqual([301, HOME + '/data/?a=1']);
  });
  // A web address set for another page of the GitHub site moved Dale away on Dec 27, 2026.
  it.each(['https://drive.jeffchristman.com/dale/', 'https://jwchr.github.io/other/'])('never follows a forward to %s', async location => {
    const { answer } = await open('/', {}, () => new Response(null, { status: 301, headers: { location } }));
    expect([answer.status, answer.headers.get('location')]).toEqual([502, null]);
  });
  it('says so when GitHub is out of reach, as a failure the saved copy on the phone steps in for', async () => {
    const { answer } = await open('/', {}, () => Promise.reject(new TypeError('down')));
    expect([answer.status, answer.headers.get('cache-control')]).toEqual([502, 'no-store']);
  });
  it('goes to https and takes no other kind of request', async () => {
    const plain = await open('http://dale.jeffchristman.com/data/x.json?a=1');
    expect([plain.answer.status, plain.answer.headers.get('location'), plain.asked.mock.calls.length]).toEqual([302, HOME + '/data/x.json?a=1', 0]);
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) expect((await open('/', { method })).answer.status).toBe(405);
  });
});

it('lets only Dale\'s two addresses use its server', () => {
  for (const origin of [HOME, 'https://jwchr.github.io']) expect([isDaleOrigin(origin), allowedOrigin(origin)]).toEqual([true, origin]);
  for (const origin of [null, 'null', 'http://dale.jeffchristman.com', 'https://jeffchristman.com', 'https://drive.jeffchristman.com', 'https://dale.jeffchristman.com.example.com']) {
    expect([isDaleOrigin(origin), allowedOrigin(origin)]).toEqual([false, 'https://jwchr.github.io']);
  }
});

describe('the whole server', () => {
  afterEach(() => vi.unstubAllGlobals());
  const router = createRouter(nyDataset(2, [nyTrip('fixture-trip', [0, 5, 10])]));
  const env = { NJT_API_USERNAME: '', NJT_API_PASSWORD: '', get FEED(): never { throw new Error('Must not reach the feed'); } };
  // Every path with a check of its own, asked in a way it refuses for some other reason than the address.
  it.each(['/v1/schedule-version', '/v1/earth/tile/x', '/v1/earth/root', '/v1/road-ahead', '/v1/chargers', '/v1/chargers/change', '/v1/road-times'])('answers both addresses and no other at %s', async path => {
    const ask = async (origin: string) => {
      const answer = await router.fetch(new Request('https://worker.example.test' + path, { headers: { origin } }), env);
      return { status: answer.status, allowed: answer.headers.get('access-control-allow-origin') };
    };
    const old = await ask('https://jwchr.github.io');
    expect(old.status).not.toBe(403);
    expect(old.allowed).toBe('https://jwchr.github.io');
    expect(await ask(HOME)).toEqual({ status: old.status, allowed: HOME });
    const method = path.includes('chargers') || path.includes('root') || path.includes('road-times') ? 'POST' : 'GET';
    const other = await router.fetch(new Request('https://worker.example.test' + path, { method, headers: { origin: 'https://example.com' }, ...(method === 'POST' && { body: '{}' }) }), env);
    expect(other.status).toBe(403);
  });
  it.each(['/v1/buses', '/v1/owner/history', '/v1/schedule'])('shows nothing of itself at its own address: %s', async path => {
    const github = vi.fn(async () => new Response('none', { status: 404 }));
    vi.stubGlobal('fetch', github);
    expect((await router.fetch(new Request(HOME + path), env)).status).toBe(404);
    expect(github).toHaveBeenCalledOnce();
  });
});
