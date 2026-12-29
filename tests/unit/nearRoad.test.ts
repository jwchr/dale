import { describe, expect, it } from 'vitest';
import { easeToRoad, nearRoad, type RoadPiece } from '../../src/domain/nearRoad';

// Made-up streets around one corner: a north-south street, an east-west one crossing it, and a one-way street 20 m further east.
const LAT = 111_320, LON = LAT * Math.cos(40.9 * Math.PI / 180), spot = (east: number, north: number) => ({ lat: 40.9 + north / LAT, lon: -74 + east / LON });
const piece = (e1: number, n1: number, e2: number, n2: number, oneway = false): RoadPiece => {
  const a = spot(e1, n1), b = spot(e2, n2); return { lon1: a.lon, lat1: a.lat, lon2: b.lon, lat2: b.lat, oneway };
};
const main = piece(0, -500, 0, 500), cross = piece(-500, 0, 500, 0), oneway = piece(20, 500, 20, -500, true), streets = [main, cross];
const meters = (at: { lat: number; lon: number }) => ({ east: (at.lon + 74) * LON, north: (at.lat - 40.9) * LAT });

describe('the street a bus is drawn on', () => {
  it('is the nearest one that runs the way the bus is going, even when a cross street is nearer', () => {
    const on = nearRoad(streets, spot(12, 5), 10)!;
    expect(meters(on).east).toBeCloseTo(0, 1); expect(meters(on).north).toBeCloseTo(5, 1); expect(on.heading).toBeCloseTo(0, 3);
    expect(meters(nearRoad(streets, spot(12, 5), 95)!).north).toBeCloseTo(0, 1);
  });
  it('faces the way the bus is going on a two-way street, whichever way the street was drawn', () => {
    expect(nearRoad([main], spot(8, 0), 175)!.heading).toBeCloseTo(180, 3);
  });
  it('is never a one-way street against its traffic', () => {
    expect(meters(nearRoad([main, oneway], spot(14, 100), 0)!).east).toBeCloseTo(0, 1);
    expect(meters(nearRoad([main, oneway], spot(14, 100), 180)!).east).toBeCloseTo(20, 1);
  });
  it('says when the street runs underground, and stops saying it once the bus is out', () => {
    const tube = { ...main, tunnel: true };
    expect(nearRoad([tube], spot(5, 0), 0)!.tunnel).toBe(true);
    const inside = easeToRoad(undefined, spot(5, 0), 0, true, [tube], 0);
    expect(inside.tunnel).toBe(true);
    expect(easeToRoad(inside, spot(5, 10), 0, true, [tube], 100).tunnel).toBe(true);
    expect(easeToRoad(inside, spot(5, 20), 0, true, [main], 100)).not.toHaveProperty('tunnel');
  });
  it('is none when no street is near or none runs its way: a garage or a parking lot', () => {
    expect(nearRoad(streets, spot(60, 60), 0)).toBeUndefined();
    expect(nearRoad([main], spot(10, 0), 90)).toBeUndefined();
    expect(nearRoad([], spot(0, 0), 0)).toBeUndefined();
  });
  it('stays the same street for a driving bus carried straight on past a curve, but not for a standing one', () => {
    // The street bends 30 degrees east; 90 m on, straight ahead is 45 m away from it.
    const bend = [piece(0, -500, 0, 0), piece(0, 0, 250, 433)];
    const on = nearRoad(bend, spot(0, 90), 0, true)!;
    expect(on.heading).toBeCloseTo(30, 0); expect(meters(on).east).toBeCloseTo(39, 0);
    expect(nearRoad(bend, spot(0, 90), 0)).toBeUndefined();
  });
  it('is the nearest of all for a bus whose direction is not known yet, and ends where the street ends', () => {
    expect(meters(nearRoad(streets, spot(12, 5), undefined)!).north).toBeCloseTo(0, 1);
    expect(meters(nearRoad([main], spot(3, 510), undefined)!).north).toBeCloseTo(500, 1);
  });
});

describe('moving onto a street', () => {
  it('is at once when a bus comes into view, then a little at a time', () => {
    const first = easeToRoad(undefined, spot(10, 100), 0, false, [main], 50);
    expect(meters({ lat: spot(10, 100).lat + first.lat, lon: spot(10, 100).lon + first.lon }).east).toBeCloseTo(0, 1);
    // It turned onto the cross street: 50 ms later it has swung a little of the way, 3 seconds later nearly all of it.
    const soon = easeToRoad(first, spot(10, 3), 90, false, streets, 50), later = easeToRoad(first, spot(10, 3), 90, false, streets, 3000);
    expect(soon.heading).toBeGreaterThan(5); expect(soon.heading).toBeLessThan(15); expect(later.heading).toBeGreaterThan(88);
    expect(Math.abs(soon.lon - first.lon) * LON).toBeLessThan(1.5);
  });
  it('swings the short way round past north', () => {
    const turned = easeToRoad({ lat: 0, lon: 0, heading: 350 }, spot(0, 0), 10, false, [], 200).heading!;
    expect(turned > 350 || turned < 10).toBe(true);
  });
  it('lets go of the street a little at a time where there is none', () => {
    const off = easeToRoad({ lat: 0, lon: 10 / LON, heading: 0 }, spot(300, 300), 0, false, streets, 500);
    expect(off.lon * LON).toBeCloseTo(10 / Math.E, 1);
  });
});
