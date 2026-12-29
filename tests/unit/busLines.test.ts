import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeLine, encodeLine, parseBusLines, withBusLines, type BusLines } from '../../src/domain/busLines';
import type { Line } from '../../src/domain/deadReckon';
// @ts-expect-error The Node build script is plain JavaScript.
import { buildBusLines, busLinesRefusal, straighten } from '../../scripts/refresh-bus-lines.mjs';

const file = (routes: BusLines['routes']): BusLines => ({ version: 1, source: { name: 'Test bus', url: 'https://example.test/bus.zip' }, routes });
const ROAD = [[40.8, -74], [40.81, -74], [40.81, -73.99]] as const;

describe('the streets of every bus route', () => {
  it('writes and reads Google\'s own example of the format', () => {
    const places = [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]] as const;
    expect(encodeLine(places)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(decodeLine('_p~iF~ps|U_ulLnnqC_mqNvxq`@')!.map(([lat, lon]) => [lat, lon])).toEqual(places);
  });
  it('counts the meters along a line', () => {
    const line = decodeLine(encodeLine(ROAD))!;
    expect(line.map(p => Math.round(p[2]))).toEqual([0, 1112, 1954]);
  });
  it('takes no line that is cut short, off the globe or a single place', () => {
    const whole = encodeLine(ROAD);
    expect(decodeLine(whole.slice(0, -1))).toBeUndefined();
    expect(decodeLine(`${whole}~`)).toBeUndefined();
    expect(decodeLine('é')).toBeUndefined();
    expect(decodeLine('')).toBeUndefined();
    expect(decodeLine(encodeLine([[40, -74]]))).toBeUndefined();
    expect(decodeLine(encodeLine([[40, -74], [95, -74]]))).toBeUndefined();
  });
  it('uses Dale\'s own shapes for its routes and the file\'s for the rest', () => {
    const own: Line = [[40, -74, 0], [41, -74, 111_195]], text = encodeLine(ROAD), lines = file({ 165: [text], 755: [text, 'é'] });
    const roads = withBusLines(new Map([['165', [own]]]), lines)!;
    expect(roads.get('165')).toEqual([own]);
    expect(roads.get('755')).toEqual([decodeLine(text)]);
    // Read once, then kept: the map asks on every report.
    expect(roads.get('755')).toBe(roads.get('755'));
    expect(roads.get('999')).toEqual([]);
    expect(roads.get('constructor')).toEqual([]);
    expect(withBusLines(undefined, lines)!.get('165')).toEqual([decodeLine(text)]);
    expect(withBusLines(undefined, undefined)).toBeUndefined();
  });
  it('takes only a file of bus lines', () => {
    for (const bad of [null, {}, { ...file({}), version: 2 }, { ...file({}), routes: { 1: 'x' } }, { ...file({}), routes: { 1: [2] } }, { version: 1, routes: {} }]) expect(() => parseBusLines(bad)).toThrow();
  });
  it('ships one with NJ Transit\'s routes, small enough for a phone, every shape readable', () => {
    const text = readFileSync(new URL('../../public/data/bus-lines.json', import.meta.url), 'utf8'), { routes } = parseBusLines(JSON.parse(text));
    expect(text.length).toBeLessThan(2_000_000);
    expect(Object.keys(routes).length).toBeGreaterThan(200);
    for (const route of ['1', '76', '83', '165', '755']) expect(routes[route]!.length).toBeGreaterThan(0);
    for (const shape of Object.values(routes).flat()) expect(decodeLine(shape)).toBeDefined();
  });
});

describe('making the file from NJ Transit\'s schedule', () => {
  const tables = {
    'routes.txt': 'route_id,route_short_name\n1,755\n2,165\n3,165T\n4,9\n',
    'trips.txt': 'route_id,trip_id,shape_id\n1,a,s1\n1,b,s1\n1,c,s2\n2,d,s1\n3,e,s2\n4,f,none\n',
    // Out of order, as rows may be; s2 is s1 the other way.
    'shapes.txt': '\uFEFFshape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\ns1,40.81,-74,2\ns1,40.8,-74,1\ns1,40.81,-73.99,10\n"s2",40.81,-73.99,1\ns2,40.81,-74,2\ns2,40.8,-74,3\n',
  };
  it('keeps each route\'s different shapes once, under its number', () => {
    const there = encodeLine(ROAD), back = encodeLine([...ROAD].reverse());
    expect(buildBusLines(tables).routes).toEqual({ 165: [there, back].sort(), 755: [there, back].sort() });
  });
  it('drops the points that hardly bend a line, and keeps every corner', () => {
    const m = 1 / 111_320;
    const points = [[40, -74, 1], [40 + 100 * m, -74 + 3 * m, 2], [40 + 200 * m, -74, 3], [40 + 200 * m, -74 + 50 * m, 4]];
    expect(straighten(points)).toEqual([points[0], points[2], points[3]]);
  });
  it('fails on a table that is missing, lacks a column or holds a place far away', () => {
    expect(() => buildBusLines({ ...tables, 'shapes.txt': undefined })).toThrow('missing shapes.txt');
    expect(() => buildBusLines({ ...tables, 'shapes.txt': 'shape_id,shape_pt_lat\ns1,40\n' })).toThrow('missing column shape_pt_lon');
    expect(() => buildBusLines({ ...tables, 'shapes.txt': `${tables['shapes.txt']}s1,0,0,11\n` })).toThrow('outside New Jersey');
  });
  it('is not used when it lost more than a tenth of the routes, or grew too big', () => {
    const line = [encodeLine(ROAD)], saved = file(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i, line])));
    const without = (n: number) => file(Object.fromEntries(Object.entries(saved.routes).slice(n)));
    expect(busLinesRefusal(without(2), saved)).toBeUndefined();
    expect(busLinesRefusal(without(3), saved)).toBe('it has 17 of the 20 routes');
    expect(busLinesRefusal(file({ ...saved.routes, 99: ['x'.repeat(2_000_000)] }), saved)).toBe('it is over 2 MB');
  });
});
