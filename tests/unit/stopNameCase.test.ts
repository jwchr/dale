import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { searchStops } from '../../src/domain/direction';
import { stopNameCase } from '../../src/domain/stopNameCase';
import type { Dataset, Stop } from '../../src/domain/types';
import { displayStopName, strings } from '../../src/ui/i18n';
import { liveDataset } from '../helpers/liveBus';

const corridor = JSON.parse(readFileSync('public/data/corridor.json', 'utf8')) as Dataset;

describe('stopNameCase', () => {
  it.each([
    ['W MAIN ST AT VETERANS PLZ#', 'W Main St at Veterans Plz#'],
    ['BERGENLINE AVE AT 42ND ST', 'Bergenline Ave at 42nd St'],
    ['WOODCLIFF LAKE/CHESTNUT RIDGE', 'Woodcliff Lake/Chestnut Ridge'],
    ["O'NEIL", "O'Neil"],
    ['O\u2019NEIL', 'O\u2019Neil'],
    ["D'ANGELO", "D'Angelo"],
    ["ST MARY'S AT ELM", "St Mary's at Elm"],
    ['LOWE\u2019S', 'Lowe\u2019s'],
    ['NJ,NY', 'NJ,NY'],
    ['PABT:GATE 5', 'PABT:Gate 5'],
    ['PORT AUTHORITY BUS TERMINAL', 'Port Authority Bus Terminal'],
    ['NJ TURNPIKE', 'NJ Turnpike'],
    ['1ST 3RD 11TH 42ND 165', '1st 3rd 11th 42nd 165'],
    ['THE END AT THE PARK AND RIDE ON TOP OF A HILL BY THE ROAD TO NJ IN TIME FOR THE BUS',
      'The End at the Park and Ride on Top of A Hill by the Road to NJ in Time for the Bus'],
    ['  MAIN ST,  AT (ELM-PARK)&N.Y.\tPABT#  ', '  Main St,  at (Elm-Park)&N.Y.\tPABT#  '],
    ['ÉGLISE/RİVER', 'Église/Rİver'],
    ['Secaucus Junction', 'Secaucus Junction'],
    ['MAIN St AT ELM', 'MAIN St AT ELM'],
    ['ÉGLISE é', 'ÉGLISE é'],
    ['', ''],
  ])('formats %j as %j', (input, expected) => {
    expect(stopNameCase(input)).toBe(expected);
    expect(stopNameCase(input).length).toBe(input.length);
    expect(stopNameCase(input).toUpperCase()).toBe(input.toUpperCase());
  });

  it('keeps single letters and each supported acronym uppercase', () => {
    const input = 'N S E W J. K. NJ NY NYC US USA PABT GWB NJT NJTP JFK MSG PATH II III IV VA NE NW SE SW YMCA CVS HS PO TV RR ABC';
    expect(stopNameCase(input)).toBe(input);
  });

  it.each([
    ['bundled schedule', corridor],
    ['synthetic GTFS schedule', liveDataset],
  ])('preserves the spelling of every stop in the %s', (_source, dataset) => {
    for (const { name } of dataset.stops) {
      const display = stopNameCase(name);
      expect(display.toUpperCase(), name).toBe(name.toUpperCase());
      expect(display.match(/\p{Lu}{4,}/gu) ?? [], name).toSatisfy((runs: string[]) =>
        runs.every(run => ['PABT', 'NJTP', 'PATH', 'YMCA'].includes(run)));
    }
  });

  it.each(['en', 'es'] as const)('shows and finds the same stop name in %s', (lang) => {
    const t = strings[lang];
    const stop = liveDataset.stops.find(s => s.id === '2')!;
    const label = (s: Stop) => displayStopName(s, t);
    expect(stop.name).toBe('MAIN ST, AT ELM');
    expect(label(stop)).toBe('Main St, at Elm');
    for (const query of [stop.name, label(stop)]) {
      expect(searchStops(liveDataset, query, 20, label)).toContain(stop);
    }
    expect(displayStopName({ ...stop, terminal: 'GWB' }, t)).toBe(t.commuteGwb);
    expect(displayStopName(undefined, t)).toBe(t.unknownStop);
  });
});
