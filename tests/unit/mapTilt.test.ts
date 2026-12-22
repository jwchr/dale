import { describe, expect, it } from 'vitest';
import { aheadOf, bearingBetween, onMap, TILT_LEAD_METERS, TILT_PITCH, TILT_ZOOM, tiltStart, tripBearing } from '../../src/domain/mapTilt';

const stop = (lat: number, lon: number, state: 'passed' | 'next' | 'alight' | 'ahead' = 'ahead') => ({ lat, lon, state });

describe('tilted map camera', () => {
  it('points the compass the right way', () => {
    expect(bearingBetween({ lat: 40, lon: -74 }, { lat: 41, lon: -74 })).toBeCloseTo(0, 5);
    expect(bearingBetween({ lat: 40, lon: -74 }, { lat: 39, lon: -74 })).toBeCloseTo(180, 5);
    expect(bearingBetween({ lat: 40, lon: -74 }, { lat: 40, lon: -73 })).toBeGreaterThan(89);
    expect(bearingBetween({ lat: 40, lon: -74 }, { lat: 40, lon: -73 })).toBeLessThan(90);
    expect(bearingBetween({ lat: 40, lon: -74 }, { lat: 40, lon: -75 })).toBeGreaterThan(270);
  });

  it('steps a distance in a compass direction', () => {
    expect(aheadOf({ lat: 40, lon: -74 }, 0, 1113.2).lat).toBeCloseTo(40.01, 5);
    expect(aheadOf({ lat: 40, lon: -74 }, 90, 1000).lon).toBeGreaterThan(-74);
    expect(aheadOf({ lat: 40, lon: -74 }, 90, 1000).lat).toBeCloseTo(40, 6);
  });

  it('looks from the boarding stop toward the stop where the rider gets off', () => {
    // Boarding in North Jersey, getting off in Midtown: the camera looks south-east.
    const stops = [stop(41.0, -74.2, 'passed'), stop(40.9, -74.03, 'next'), stop(40.85, -74.0), stop(40.757, -73.991, 'alight'), stop(40.5, -73.5)];
    const b = tripBearing(stops);
    expect(b).toBeGreaterThan(150); expect(b).toBeLessThan(175);
    // The opposite ride looks the opposite way.
    const back = tripBearing([stop(40.757, -73.991, 'next'), stop(40.9, -74.03, 'alight')]);
    expect(Math.abs(Math.abs(back - b) - 180)).toBeLessThan(2);
  });

  it('falls back to first stop to last stop, and to north when there is no direction', () => {
    expect(tripBearing([stop(40, -74), stop(40.5, -74), stop(41, -74)])).toBeCloseTo(0, 5);
    expect(tripBearing([stop(40, -74)])).toBe(0);
    expect(tripBearing([])).toBe(0);
    expect(tripBearing([stop(40, -74), stop(40, -74)])).toBe(0);
  });

  it('starts just ahead of the bus when it reports, else of the rider\'s stop', () => {
    const stops = [stop(41, -74.2, 'passed'), stop(40.9, -74.03, 'next'), stop(40.757, -73.991, 'alight')];
    const metres = (a: [number, number], b: { lat: number; lon: number }) => Math.hypot((a[1] - b.lat) * 111_320, (a[0] - b.lon) * 111_320 * Math.cos(b.lat * Math.PI / 180));
    const onBus = tiltStart(stops, { lat: 40.95, lon: -74.1 })!;
    expect(onBus).toMatchObject({ zoom: TILT_ZOOM, pitch: TILT_PITCH });
    expect(metres(onBus.center, { lat: 40.95, lon: -74.1 })).toBeCloseTo(TILT_LEAD_METERS, 0);
    // Ahead means toward where the rider gets off: south of the stop on this ride.
    const atStop = tiltStart(stops)!;
    expect(metres(atStop.center, { lat: 40.9, lon: -74.03 })).toBeCloseTo(TILT_LEAD_METERS, 0);
    expect(atStop.center[1]).toBeLessThan(40.9);
    expect(metres(tiltStart([stop(41, -74.2, 'passed'), stop(40.8, -74, 'ahead')])!.center, { lat: 40.8, lon: -74 })).toBeCloseTo(TILT_LEAD_METERS, 0);
    expect(tiltStart([stop(41, -74.2, 'passed')])?.center).toEqual([-74.2, 41]);
    expect(tiltStart([])).toBeUndefined();
  });
  it('says whether a screen point is on the map, a margin in from the edges', () => {
    expect(onMap({ x: 195, y: 240 }, 390, 480)).toBe(true);
    expect(onMap({ x: 24, y: 456 }, 390, 480)).toBe(true);
    expect(onMap({ x: 10, y: 240 }, 390, 480)).toBe(false);
    expect(onMap({ x: 380, y: 240 }, 390, 480)).toBe(false);
    expect(onMap({ x: 195, y: -40 }, 390, 480)).toBe(false);
    expect(onMap({ x: 195, y: 470 }, 390, 480)).toBe(false);
  });
});
