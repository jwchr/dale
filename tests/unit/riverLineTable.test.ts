import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
// @ts-expect-error The Node build script is JavaScript.
import { buildRiverLineTable, generateRiverLineTable } from '../../scripts/build-river-line-table.mjs';
import { scheduledRiverTrips } from '../../worker/data-checks';

const fixture = new URL('../fixtures/gtfs-river-line/', import.meta.url);
const readFixture = async (): Promise<Record<string, string>> => Object.fromEntries(await Promise.all((await readdir(fixture)).map(async name =>
  [name, await readFile(new URL(name, fixture), 'utf8')])));

describe('River Line static schedule', () => {
  it('counts only the named route, honors exceptions and carries trips into the next Eastern calendar date', async () => {
    const table = buildRiverLineTable(await readFixture());
    const trips = (at: string) => scheduledRiverTrips(table, Date.parse(at));
    expect(Object.keys(table)).toEqual(['20261101', '20261102', '20261103', '20261104', '20261105']);
    expect(trips('2026-11-01T23:30:00-05:00')).toBe(1);
    expect(trips('2026-11-02T00:00:00-05:00')).toBe(1);
    expect(trips('2026-11-02T00:30:00-05:00')).toBe(0);
    expect(trips('2026-11-02T23:45:00-05:00')).toBe(0);
    expect(trips('2026-11-03T00:10:00-05:00')).toBe(0);
    expect(trips('2026-11-03T10:00:00-05:00')).toBe(1);
    expect(trips('2026-11-03T10:30:00-05:00')).toBe(0);
    expect(trips('2026-11-04T10:00:00-05:00')).toBe(0);
    expect(trips('2026-11-05T00:10:00-05:00')).toBe(1);
    expect(trips('2026-11-06T00:10:00-05:00')).toBeNull();
  });

  it('distinguishes the repeated Eastern hour on the fall clock change', async () => {
    const table = buildRiverLineTable(await readFixture());
    expect(table['20261101']).toHaveLength(50);
    expect(scheduledRiverTrips(table, Date.parse('2026-11-01T01:50:00-04:00'))).toBe(1);
    expect(scheduledRiverTrips(table, Date.parse('2026-11-01T01:50:00-05:00'))).toBe(0);
  });

  it('requires the route name even if the route ID is 16', async () => {
    const files = await readFixture();
    files['routes.txt'] = files['routes.txt']!.replace('River LINE', 'Test Shuttle');
    expect(() => buildRiverLineTable(files)).toThrow('could not identify River Line route 16 by name');
  });

  it('downloads through the shared bounded GET and writes only dates and counts from the fixture ZIP', async () => {
    const files = await readFixture();
    const zip = new Uint8Array(zipSync(Object.fromEntries(Object.entries(files).map(([name, body]) => [`nested/${name}`, strToU8(body)]))));
    const temp = await mkdtemp(join(tmpdir(), 'dale-river-test-')), out = join(temp, 'river-line-trips.ts');
    try {
      const urls: string[] = [];
      const fetchImpl = async (url: string, init: RequestInit) => {
        urls.push(url);
        expect(init.method).toBe('GET');
        expect(init.redirect).toBe('manual');
        if (urls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://content.njtransit.com/rail.zip' } });
        return new Response(zip);
      };
      expect(await generateRiverLineTable({ fetchImpl, out })).toBe(5);
      expect(urls).toEqual(['https://www.njtransit.com/rail_data.zip', 'https://content.njtransit.com/rail.zip']);
      const result = await readFile(out, 'utf8');
      const rows = result.split('\n').filter(line => line.startsWith("  '"));
      expect(rows).toHaveLength(5);
      expect(rows.every(line => /^  '\d{8}': \[\d+(,\d+)*\],$/.test(line))).toBe(true);
      expect(result).not.toMatch(/overnight|day-trip|regular|first/);
      await expect(generateRiverLineTable({ fetchImpl: async () => new Response('bad zip'), out })).rejects.toThrow();
      expect(await readFile(out, 'utf8')).toBe(result);
      expect(await readdir(temp)).toEqual(['river-line-trips.ts']);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});
