import { describe, expect, it } from 'vitest';
import { compileCountyShapes } from '../../worker/county-shapes';
import { NJ_COUNTIES } from '../../worker/nj-counties';

// Town centers well inside each county (approximate public coordinates), plus places outside North Jersey.
const PLACES: [string, number, number, string | undefined][] = [
  ['Hackensack', -74.0434, 40.8859, 'bergen'],
  ['Paramus', -74.0754, 40.9445, 'bergen'],
  ['Fort Lee bus plaza', -73.9707, 40.8510, 'bergen'],
  ['Newark Penn Station', -74.1645, 40.7342, 'essex'],
  ['Paterson', -74.1718, 40.9168, 'passaic'],
  ['Hoboken Terminal', -74.0288, 40.7352, 'hudson'],
  ['Exchange Place, Jersey City', -74.0330, 40.7163, 'hudson'],
  ['Bayonne', -74.1143, 40.6687, 'hudson'],
  ['Union City', -74.0263, 40.7795, 'hudson'],
  ['Morristown', -74.4810, 40.7968, 'morris'],
  ['Newton', -74.7527, 41.0582, 'sussex'],
  ['Elizabeth', -74.2107, 40.6640, 'union'],
  ['Belvidere', -75.0777, 40.8298, 'warren'],
  ['Port Authority Bus Terminal', -73.9903, 40.7570, undefined],
  ['Trenton', -74.7429, 40.2206, undefined],
  ['New Brunswick', -74.4474, 40.4862, undefined],
];

describe('North Jersey county shapes (Census 2024, 1:500,000)', () => {
  const county = compileCountyShapes(NJ_COUNTIES);
  it('has the eight North Jersey counties and stays small', () => {
    expect(NJ_COUNTIES.map(c => c.name).sort()).toEqual(['bergen', 'essex', 'hudson', 'morris', 'passaic', 'sussex', 'union', 'warren']);
    expect(JSON.stringify(NJ_COUNTIES).length).toBeLessThan(64 * 1024);
  });
  it.each(PLACES)('%s is in %s', (_name, lon, lat, want) => {
    expect(county(lon, lat)).toBe(want);
  });
});
