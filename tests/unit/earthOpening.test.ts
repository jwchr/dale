import { afterEach, describe, expect, it, vi } from 'vitest';
import { EARTH_ROOT_PATH, EARTH_TILE_PATH } from '../../src/domain/earthPaths';
import { forgetEarth, openEarth, tileAddress } from '../../src/earth/opening';
import { EARTH_ROOT, EARTH_TILES } from '../../worker/earth';

const API = 'https://dale.example', HOUR = 3_600_000;
const root = { asset: { version: '1.1' }, root: { children: [{ children: [{ content: { uri: '/v1/3dtiles/datasets/D/files/F.json?session=S-1' } }] }] } };
const server = (now: number, body: unknown = { until: now + 3 * HOUR, pass: 'P', root }, status = 200) => vi.fn(async () => Response.json(body, { status }));
afterEach(forgetEarth);

describe('opening Google\'s 3D scene', () => {
  it('goes to the addresses Dale\'s server answers', () => {
    expect([EARTH_ROOT_PATH, EARTH_TILE_PATH]).toEqual([EARTH_ROOT, EARTH_TILES]);
  });
  it('spends one opening for as long as it lasts, also when two screens ask at once', async () => {
    const ask = server(0), first = openEarth(API, 'k', ask, () => 0), second = openEarth(API, 'k', ask, () => 0);
    expect((await first)?.session).toBe('S-1'); expect(await second).toEqual(await first);
    await openEarth(API, 'k', ask, () => 2.5 * HOUR);
    expect(ask).toHaveBeenCalledTimes(1);
    await openEarth(API, 'k', ask, () => 2.9 * HOUR);
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it('sends the sign-in in the body, never in the address', async () => {
    const ask = server(0);
    await openEarth(API, 'my-sign-in', ask as unknown as typeof fetch, () => 0);
    const [url, init] = ask.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe(`${API}${EARTH_ROOT_PATH}`); expect(init).toMatchObject({ method: 'POST', body: '{"key":"my-sign-in"}', credentials: 'omit' });
  });
  it('is none when the server says no, answers nonsense or cannot be reached, and may be asked again', async () => {
    for (const ask of [server(0, { error: 'earth_day' }, 429), server(0, { until: 9, pass: 'P', root: {} }), server(0, null), vi.fn(async () => { throw new Error('offline'); })])
      expect(await openEarth(API, 'k', ask as unknown as typeof fetch, () => 0)).toBeUndefined();
    expect(await openEarth(API, 'k', server(0), () => 0)).toBeDefined();
  });
  it('asks Dale\'s server, not Google, for each tile, with the session it was given', () => {
    const opening = { root: '', pass: 'P.1', session: 'S-1', until: 0 };
    expect(tileAddress(API, 'https://tile.googleapis.com/v1/3dtiles/datasets/D/files/F.glb', opening)).toBe(`${API}/v1/earth/tile/v1/3dtiles/datasets/D/files/F.glb?session=S-1&pass=P.1`);
    expect(tileAddress(API, 'https://tile.googleapis.com/v1/3dtiles/datasets/D/files/F.json?session=S-2', opening)).toContain('session=S-2&');
  });
});
