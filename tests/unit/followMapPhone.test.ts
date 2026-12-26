import type { Map as MapLibreMap } from 'maplibre-gl';
import { expect, it, vi } from 'vitest';
import { updatePhoneDot } from '../../src/ui/RouteMap';

it('sets only the phone overlay when a fix moves or is removed', () => {
  const phone = { setData: vi.fn() }, bus = { setData: vi.fn() };
  const getSource = vi.fn((id: string) => id === 'you' ? phone : bus);
  const map = { getSource, fitBounds: vi.fn(), jumpTo: vi.fn(), panTo: vi.fn(), zoomTo: vi.fn(), setStyle: vi.fn() };
  const mapSource = map as unknown as Pick<MapLibreMap, 'getSource'>;
  updatePhoneDot(mapSource, { lat: 40.8895226, lon: -74.0134639 });
  updatePhoneDot(mapSource, { lat: 40.89289975, lon: -73.9729851 });
  updatePhoneDot(mapSource, undefined);
  expect(getSource.mock.calls).toEqual([['you'], ['you'], ['you']]);
  expect(phone.setData.mock.calls.map(([data]) => data.features.map((f: { geometry: { coordinates: number[] } }) => f.geometry.coordinates))).toEqual([
    [[-74.0134639, 40.8895226]], [[-73.9729851, 40.89289975]], [],
  ]);
  for (const cameraOrTiles of [bus.setData, map.fitBounds, map.jumpTo, map.panTo, map.zoomTo, map.setStyle]) {
    expect(cameraOrTiles).not.toHaveBeenCalled();
  }
});
