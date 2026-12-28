import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { searchStops } from '../../src/domain/direction';
import { placeNameCase, stopNameCase } from '../../src/domain/stopNameCase';
import { routeHeadsign } from '../../src/domain/routeDisplay';
import { parseDataset, withTownNames } from '../../src/domain/dataset';
import type { Dataset, Stop } from '../../src/domain/types';
import { displayStopName, strings } from '../../src/ui/i18n';
import { liveDataset } from '../helpers/liveBus';

const corridor = JSON.parse(readFileSync('public/data/corridor.json', 'utf8')) as Dataset;

describe('stopNameCase', () => {
  it.each([
    ['W MAIN ST AT VETERANS PLZ#', 'W Main St at Veterans Plz'],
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
    ['  MAIN ST,  AT (ELM-PARK)&N.Y.\tPABT#  ', '  Main St,  at (Elm-Park)&N.Y.\tPABT  '],
    ['ÉGLISE/RİVER', 'Église/Rİver'],
    ['Secaucus Junction', 'Secaucus Junction'],
    ['MAIN St AT ELM', 'MAIN St AT ELM'],
    ['ÉGLISE é', 'ÉGLISE é'],
    ['', ''],
  ])('formats %j as %j', (input, expected) => {
    expect(stopNameCase(input)).toBe(expected);
    // Only capitals change, and a closing "#" goes.
    expect(stopNameCase(input).toUpperCase()).toBe(input.replace(/#(?=\s*$)/, '').toUpperCase());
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

  it('reads real NJ Transit headsigns and town names in normal case, keeping route codes', () => {
    expect(routeHeadsign('109D LYNDHURST N ARLINGTON BELLEVILLE N NEWARK', '109', 'Turnpike Express')).toBe('109D Lyndhurst N Arlington Belleville N Newark');
    expect(routeHeadsign('127L RIDGEFIELD  VIA SHALER BLVD', '127', 'Turnpike Express')).toBe('127L Ridgefield via Shaler Blvd');
    expect(routeHeadsign('153T FORT LEE TURNPIKE EXP CLIFFSIDE PARK', '153', 'Turnpike Express')).toBe('153T Fort Lee Turnpike Exp Cliffside Park');
    expect(routeHeadsign('175 NEW YORK GW BRIDGE BUS STATION', '175', 'Turnpike Express')).toBe('175 New York GW Bridge Bus Station');
    expect(routeHeadsign('163 PARAMUS GS PLAZA/IKEA', '163', 'Turnpike Express')).toBe('163 Paramus GS Plaza/IKEA');
    expect(placeNameCase('TEANECK TWP')).toBe('Teaneck Twp');
    expect(placeNameCase(' NORTH  BERGEN TWP ')).toBe('North Bergen Twp');
    expect(stopNameCase('RT 4 AT 17A')).toBe('Rt 4 at 17A');
    expect(stopNameCase('5TH AVE AT 42ND ST')).toBe('5th Ave at 42nd St');
  });

  it('shows town names in normal case once the schedule is loaded', () => {
    const raw = JSON.parse(JSON.stringify(liveDataset));
    raw.stops[0].city = 'TEANECK TWP';
    const parsed = parseDataset(raw);
    expect(withTownNames(parsed).stops[0]!.city).toBe('Teaneck Twp');
    // The parsed schedule itself is untouched, so release checks can compare it byte for byte.
    expect(parsed.stops[0]!.city).toBe('TEANECK TWP');
  });

  it('keeps parseDataset byte-identical for capitalized town names (Worker release gate)', () => {
    const raw = JSON.parse(JSON.stringify(liveDataset));
    raw.stops[0].city = 'TEANECK TWP';
    const text = JSON.stringify(raw);
    expect(JSON.stringify(parseDataset(JSON.parse(text)))).toBe(text);
  });
});
