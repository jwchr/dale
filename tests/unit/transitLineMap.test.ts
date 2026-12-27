import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { MapStop } from '../../src/ui/RouteMap';
import { TransitLineMap } from '../../src/ui/TransitLineMap';
import { strings } from '../../src/ui/i18n';

const text = strings.en.maps;
const stops: MapStop[] = [0, 1, 2].map(i => ({ id: `S${i}`, name: `Stop ${i}`, lat: 40.9 + i * 0.01, lon: -74, state: 'ahead' }));
const draw = (bus: { lat: number; lon: number; offTrip?: boolean }) => renderToStaticMarkup(createElement(TransitLineMap, { stops, bus, text }));

it('marks a bus between its stops only while it is on this trip', () => {
  const end = { lat: 40.92, lon: -74 };
  expect(draw(end)).toContain(text.marker);
  // Waiting at the far end for this trip: its place on the street is real, but not along the line.
  expect(draw({ ...end, offTrip: true })).not.toContain(text.marker);
  expect(draw({ ...end, offTrip: true })).toContain(text.unplaced);
});
