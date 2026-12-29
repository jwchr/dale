import type { LayerSpecification } from 'maplibre-gl';
import { describe, expect, it } from 'vitest';
import { CLOSE_ZOOM, drawSign, enlarged, metersPerPixel, photoLayer, photoSource, SHORTEST, signLayer, withPhoto } from '../../src/ui/liveMapUpClose';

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
  it('draws only a sign it was asked for', () => {
    expect(drawSign('townspot', 2)).toBeUndefined();
    expect(drawSign('', 2)).toBeUndefined();
  });
});
