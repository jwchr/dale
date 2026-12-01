import { describe, it, expect } from 'vitest';
import { CORRIDOR_LINES, corridorLine, onCorridorLine } from '../../src/domain/corridor';
// @ts-expect-error existing builder is ESM
import { corridorShortNames } from '../../scripts/gtfs-lib.mjs';

describe('corridor lines', () => {
  it('accepts every covered line and its lettered variants', () => {
    for (const line of CORRIDOR_LINES) { expect(onCorridorLine(line)).toBe(true); expect(corridorLine(`${line}X`)).toBe(line); }
    for (const name of ['165T', '163S', '166X', '168']) expect(onCorridorLine(name)).toBe(true);
  });
  it('rejects other routes and junk', () => {
    for (const name of ['1650', '16', '', '65', '162', '169', '165-T', ' 165', 'X165', null, 165]) expect(onCorridorLine(name)).toBe(false);
    expect(corridorLine('1650')).toBeUndefined();
  });
  it('builds the route list from the published feed, so a new lettered bus is never left out', () => {
    const routes = 'route_id,agency_id,route_short_name,route_long_name,route_type\n'
      + ['1,NJT,165,A,3', '2,NJT,165t,A,3', '3,NJT,166X,A,3', '4,NJT,168,A,3', '5,NJT,127,A,3', '6,NJT,190,A,3', '7,NJT,1650,A,3'].join('\n') + '\n';
    expect(corridorShortNames({ 'routes.txt': routes })).toEqual(['127', '165', '165T', '166X', '168']);
  });
});
