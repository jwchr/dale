import type { LayerSpecification } from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLOSE_ZOOM, drawSign, enlarged, loadPhoto, metersPerPixel, photoAt, photoLayer, photoSource, SHORTEST, signImage, signLayer, signName, withPhoto } from '../../src/ui/liveMapUpClose';

describe('the live map up close (D138)', () => {
  it('draws a bus its real size as soon as that can be seen, and never shorter than it can be found', () => {
    // At zoom 19 in North Jersey a 13.7 m bus is about 121 pixels; two blocks up it is held at 24.
    expect(metersPerPixel(40.89, 19)).toBeCloseTo(0.1129, 3);
    expect(enlarged('bus', 40.89, 19)).toBe(1);
    expect(enlarged('bus', 40.89, 17)).toBe(1);
    const times = enlarged('bus', 40.89, 15);
    expect(13.7 * times / metersPerPixel(40.89, 15)).toBeCloseTo(SHORTEST, 5);
  });
  it('puts the photos over the ground and under the names, and changes nothing further out', () => {
    const detail = [
      { id: 'streets', type: 'line', source: 's' }, { id: 'towns', type: 'symbol', source: 's', minzoom: 5, paint: { 'text-color': '#888888' } },
      { id: 'counties', type: 'symbol', source: 's', maxzoom: 11 }, { id: 'shops', type: 'symbol', source: 's', minzoom: 15 },
    ] as LayerSpecification[];
    const out = withPhoto(detail);
    expect(out.map(layer => layer.id)).toEqual(['streets', 'photo', 'towns', 'towns-photo', 'counties', 'shops']);
    expect(out[2]).toMatchObject({ maxzoom: CLOSE_ZOOM, paint: { 'text-color': '#888888' } });
    expect(out[3]).toMatchObject({ minzoom: CLOSE_ZOOM, paint: { 'text-color': '#111111' } });
    expect(out[4]).toEqual(detail[2]);
  });
  it('asks the state for photos only up close, and stands the signs only there', () => {
    expect([photoSource.minzoom, photoLayer.minzoom, signLayer.minzoom]).toEqual([CLOSE_ZOOM, CLOSE_ZOOM, CLOSE_ZOOM]);
    expect(photoSource.attribution).toContain('NJ Office of GIS');
  });
  it('names the followed one\'s sign apart from the rest, the same way on the flat map and in Google\'s scene', () => {
    const bus = { color: '#111111', ink: '#ffffff', route: '165' };
    expect(signName(bus)).toBe('sign|#111111|#ffffff|165');
    expect(signName({ ...bus, mine: true })).toBe('mysign|#111111|#ffffff|165');
    expect(JSON.stringify(signImage('mock-mid'))).toContain('["case",["==",["get","key"],"mock-mid"],"mysign","sign"]');
  });
  it('draws only a sign it was asked for', () => {
    expect(drawSign('townspot', 2)).toBeUndefined();
    expect(drawSign('', 2)).toBeUndefined();
  });
});

describe('where the map really has photos (D138)', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  // The squares over 40.886, -74.04 (Hackensack), and one far east of them.
  const lon = -74.04, lat = 40.886;
  const square = (z: number, x = lon) => `njphoto://${z}/${Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z)}/${Math.floor((x + 180) / 360 * 2 ** z)}`;
  const answer = (bytes: number, status = 200) => vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes), { status }));
  const load = (url: string) => loadPhoto(url, new AbortController().signal).catch(() => undefined);
  it('knows a photo from the empty picture the state sends past its border, and from no answer', async () => {
    expect(photoAt(lon, lat, 17)).toBeUndefined();
    answer(20_000); await load(square(16));
    expect(photoAt(lon, lat, 17)).toBe(true);
    // A sharper square that fails leaves the wider photo on screen; an empty one shows the drawn map.
    answer(0, 503); await load(square(18));
    expect(photoAt(lon, lat, 17)).toBe(true);
    answer(872); await load(square(18));
    expect(photoAt(lon, lat, 17)).toBe(false);
    // Further out, only the wider square is on screen.
    expect(photoAt(lon, lat, 15)).toBe(true);
    const east = -73.85;
    answer(0, 503); await load(square(18, east));
    expect(photoAt(east, lat, 17)).toBe(false);
  });
  it('takes a square the map gave up on as still unknown', async () => {
    const stop = new AbortController(); stop.abort();
    vi.stubGlobal('fetch', async () => { throw new DOMException('stopped', 'AbortError'); });
    await loadPhoto(square(18, -74.3), stop.signal).catch(() => undefined);
    expect(photoAt(-74.3, lat, 17)).toBeUndefined();
  });
});
