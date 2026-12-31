import { describe, expect, it } from 'vitest';
import { STATS_REGIONS } from '../../src/domain/stats';
import { NJ_BORDERS } from '../../src/data/njBorders';
import { areaView, BORDER_LAYERS, bordersSource } from '../../src/ui/liveMapBorders';
import { CLOSE_ZOOM } from '../../src/ui/liveMapUpClose';
import { compileCountyShapes } from '../../worker/county-shapes';

const inside = (area: keyof typeof NJ_BORDERS) => { const find = compileCountyShapes([{ name: area, rings: NJ_BORDERS[area] }]); return (lon: number, lat: number) => find(lon, lat) !== undefined; };
const bergen = inside('bergen'), north = inside('north'), nj = inside('nj');

describe('the live map\'s borders', () => {
  it.each([
    ['Hackensack', -74.0435, 40.8859, true, true, true],
    ['Mahwah', -74.1435, 41.0887, true, true, true],
    ['Paterson', -74.1718, 40.9168, false, true, true],
    ['Newark', -74.1724, 40.7357, false, true, true],
    ['Elizabeth', -74.2107, 40.664, false, true, true],
    ['Perth Amboy', -74.2654, 40.5068, false, false, true],
    ['Morristown', -74.4815, 40.7968, false, false, true],
    ['Newton', -74.7527, 41.058, false, false, true],
    ['Trenton', -74.7429, 40.2171, false, false, true],
    ['Cape May', -74.906, 38.94, false, false, true],
    ['Port Authority Bus Terminal', -73.9903, 40.7569, false, false, false],
    ['Spring Valley, NY', -74.0438, 41.1132, false, false, false],
    ['Philadelphia', -75.1652, 39.9526, false, false, false],
  ] as const)('puts %s on the right side of each', (_, lon, lat, inBergen, inNorth, inNj) => {
    expect([bergen(lon, lat), north(lon, lat), nj(lon, lat)]).toEqual([inBergen, inNorth, inNj]);
  });
  it('closes every line, and has one for each area Stats counts', () => {
    for (const rings of Object.values(NJ_BORDERS)) for (const ring of rings) expect(ring.at(-1)).toEqual(ring[0]);
    expect(STATS_REGIONS).toEqual(expect.arrayContaining(Object.keys(NJ_BORDERS)));
  });
  it('frames the whole of the area picked', () => {
    const [[west, south], [east, north]] = areaView('bergen').bounds as [[number, number], [number, number]];
    for (const [lon, lat] of NJ_BORDERS.bergen.flat()) expect(lon >= west && lon <= east && lat >= south && lat <= north).toBe(true);
    expect(east - west).toBeLessThan(0.5);
  });
  it('keeps the area clear of the buttons, taller with enlarged text', () => {
    expect(areaView('nj', 118).fitBoundsOptions.padding.bottom).toBe(158);
    expect(areaView('nj', 190).fitBoundsOptions.padding.bottom).toBe(226);
  });
  it('leaves nothing dimmed or drawn over the photos up close', () => {
    for (const layer of BORDER_LAYERS) {
      const paint = layer.paint as Record<string, unknown>, opacity = paint['fill-opacity'] ?? paint['line-opacity'];
      expect((opacity as unknown[]).slice(-2)).toEqual([CLOSE_ZOOM, 0]);
      expect(layer.maxzoom).toBe(CLOSE_ZOOM);
    }
  });
  it('cuts New Jersey out of what is dimmed', () => {
    const data = bordersSource.data as unknown as { features: { properties: { area: string }; geometry: { coordinates: unknown[] } }[] };
    expect(data.features.find(({ properties }) => properties.area === 'around-nj')!.geometry.coordinates.slice(1)).toEqual(NJ_BORDERS.nj);
    // To the edges of the world, so a wide window zoomed all the way out shows no end to the shade.
    for (const { geometry } of data.features.filter(({ properties }) => properties.area.startsWith('around-')))
      expect(geometry.coordinates[0]).toEqual(expect.arrayContaining([[-180, -85], [180, 85]]));
  });
});
