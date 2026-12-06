import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CORRIDOR_LINES, corridorLine, onCorridorLine } from '../../src/domain/corridor';
// @ts-expect-error existing builder is ESM
import { buildDataset, corridorShortNames } from '../../scripts/gtfs-lib.mjs';

describe('corridor lines', () => {
  it('contains the selected base lines in order', () => {
    expect(CORRIDOR_LINES.join(' ')).toBe(
      '109 127 128 144 145 148 151 153 154 155 156 157 158 159 160 161 162 163 164 165 166 167 168 171 175 177 178 181 182 186 188 190 191 192 195 199 321 355',
    );
  });
  it('accepts every covered line and its lettered variants', () => {
    for (const line of CORRIDOR_LINES) { expect(onCorridorLine(line)).toBe(true); expect(corridorLine(`${line}X`)).toBe(line); }
    for (const name of ['165T', '163S', '166X', '168']) expect(onCorridorLine(name)).toBe(true);
  });
  it('rejects other routes and junk', () => {
    for (const name of ['1650', '16', '', '65', '169', '196', '165-T', ' 165', 'X165', null, 165]) expect(onCorridorLine(name)).toBe(false);
    expect(corridorLine('1650')).toBeUndefined();
  });
  it('builds the route list from the published feed, so a new lettered bus is never left out', () => {
    const routes = 'route_id,agency_id,route_short_name,route_long_name,route_type\n'
      + ['1,NJT,165,A,3', '2,NJT,165t,A,3', '3,NJT,166X,A,3', '4,NJT,168,A,3', '5,NJT,127,A,3', '6,NJT,190,A,3', '7,NJT,1650,A,3', '8,NJT,162T,A,3'].join('\n') + '\n';
    expect(corridorShortNames({ 'routes.txt': routes })).toEqual(['127', '162T', '165', '165T', '166X', '168', '190']);
  });
  it('keeps a lowercase feed name on the corridor after the build (CodeRabbit, #354)', () => {
    const dir = join(__dirname, '../fixtures/gtfs-mini');
    const files: Record<string, string> = Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]));
    const lower = { ...files, 'routes.txt': files['routes.txt']!.replace(',165T,', ',165t,') };
    const names = corridorShortNames(lower);
    const ds = buildDataset(lower, { routeShortNames: names, feedVersion: 'fx', builtAt: 'x' });
    expect(ds.routes.length).toBeGreaterThan(0);
    for (const route of ds.routes) expect(onCorridorLine(route.shortName)).toBe(true);
  });
});
