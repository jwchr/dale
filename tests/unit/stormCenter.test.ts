import { describe, expect, it } from 'vitest';
import type { LatestItem, LatestSource } from '../../src/domain/latestReadings';
import { stormCenter } from '../../src/domain/stormCenter';

const now = Date.parse('2026-12-25T17:02:00Z');
const minute = 60_000;
const hour = 60 * minute;
const minuteOfDay = 12 * 60 + 2;
const groups = { 'nws-alerts': 'weather', crossingTimes: 'crossings', activeWeather: 'incidents', activeIncidents: 'incidents' } as const;
const source = (name: keyof typeof groups, items: LatestItem[], fields: Partial<LatestSource> = {}): LatestSource =>
  ({ name, group: groups[name], agency: 'Sample agency', receivedAt: now - minute, items, ...fields });
const read = (...sources: LatestSource[]) => stormCenter({ v: 1, at: now, sources }, now, minuteOfDay);
const date = (at: number) => new Date(at).toISOString();
const alert = (areaDesc: string, fields: LatestItem = {}): LatestItem => ({ event: 'Sample warning', areaDesc, ...fields });
const road = (title: string, description: string, at = now - minute): LatestItem =>
  ({ title, description, pubDate: new Date(at).toUTCString() });

describe('weather alerts', () => {
  it.each([
    ['Bergen, NJ; Passaic, NJ; Essex, NJ; Hudson, NJ; New York, NY', ['Bergen', 'Passaic', 'Essex', 'Hudson', 'Manhattan']],
    ['New York (Manhattan), NY', ['Manhattan']],
    ['Eastern Bergen; Western Bergen; Eastern Passaic; Western Passaic; Hudson; New York (Manhattan)', ['Bergen', 'Passaic', 'Hudson', 'Manhattan']],
    ['Western Essex; Eastern Essex', ['Essex']],
    ['Essex, NY; Essex; Bergen, NY', []],
  ])('matches %s', (areas, counties) => {
    const { items } = read(source('nws-alerts', [alert(areas)])).weather;
    expect(items.flatMap(item => item.counties)).toEqual(counties);
    expect(items).toHaveLength(counties.length ? 1 : 0);
  });

  it.each(['Western Essex', 'Eastern Essex'])('uses the issuing office to distinguish %s', area => {
    const nws = (office: string, areaDesc = area) => alert(areaDesc, { headline: `Sample advisory issued by NWS ${office}` });
    expect(read(source('nws-alerts', [nws('Burlington VT'), nws('Albany NY')])).weather.items).toEqual([]);
    expect(read(source('nws-alerts', [nws('Upton NY')])).weather.items[0]?.counties).toEqual(['Essex']);
    expect(read(source('nws-alerts', [nws('Albany NY', `${area}; Essex, NJ`)])).weather.items[0]?.counties).toEqual(['Essex']);
  });

  it('keeps cut-off area lists when no name matches, and leaves out a known expired alert', () => {
    const { items } = read(source('nws-alerts', [
      alert('x'.repeat(600), { event: 'Cut list', expires: 'unknown' }),
      alert('x'.repeat(599), { event: 'Short list' }),
      alert('Hudson, NJ', { event: 'Already over', expires: date(now - 1) }),
      alert('Bergen, NJ', { event: 'Ends now', expires: date(now) }),
      alert('Essex, NJ', { event: 'Ongoing', expires: '2026-12-25T12:30:00-05:00' }),
    ])).weather;
    expect(items).toMatchObject([
      { event: 'Cut list', areaCut: true, counties: [] },
      { event: 'Ongoing', areaCut: false, counties: ['Essex'], expires: now + 28 * minute },
    ]);
  });

  it('merges on event, with ordered counties, latest expiry, strongest severity and earliest effective time', () => {
    const warning = (event: string, severity: string, area: string, start: number, end: number) =>
      alert(area, { event, severity, effective: date(now + start), expires: date(now + end) });
    const { items } = read(source('nws-alerts', [
      warning('Minor event', 'Minor', 'Hudson, NJ', -hour, hour),
      warning('Merged event', 'Moderate', 'Hudson, NJ; Eastern Essex', 0, hour),
      warning('Severe later', 'Severe', 'Western Bergen', 0, hour),
      warning('Extreme event', 'Extreme', 'New York, NY', 0, hour),
      warning('Merged event', 'Severe', 'Bergen, NJ; Western Essex; Passaic, NJ; New York, NY', -minute, 2 * hour),
      warning('Moderate event', 'Moderate', 'Hudson, NJ', -hour, hour),
      warning('Other event', 'Unknown', 'Hudson, NJ', -hour, hour),
    ])).weather;
    expect(items.map(item => item.event)).toEqual(['Extreme event', 'Merged event', 'Severe later', 'Moderate event', 'Minor event', 'Other event']);
    expect(items[1]).toEqual({
      event: 'Merged event', severity: 'Severe', counties: ['Bergen', 'Passaic', 'Essex', 'Hudson', 'Manhattan'],
      expires: now + 2 * hour, effective: now - minute, count: 2, areaCut: false,
    });
  });
});

describe('source freshness', () => {
  it('uses the last good reading up to and including 15 minutes', () => {
    const recent = { receivedAt: now - 15 * minute, failedAt: now, lastFailure: 'http-error' };
    const old = { receivedAt: now - 15 * minute - 1 };
    const never = { receivedAt: undefined };
    expect(read(source('nws-alerts', [alert('Hudson, NJ')], recent)).weather).toMatchObject({ state: 'current', ageMs: 15 * minute });
    expect(read(source('nws-alerts', [alert('Hudson, NJ')], old)).weather).toMatchObject({ state: 'old', ageMs: 15 * minute + 1, items: [] });
    expect(read(source('nws-alerts', [], never)).weather).toMatchObject({ state: 'none', items: [] });
    expect(read().crossings).toMatchObject({ state: 'none' });
    expect(read().roads).toMatchObject({ state: 'none', items: [] });
    expect(read(source('activeIncidents', [road('Old source', '(Newark)')], old)).roads).toMatchObject({ state: 'old', items: [] });
    expect(read(source('activeWeather', [], recent), source('activeIncidents', [], never)).roads)
      .toMatchObject({ state: 'current', sources: [{ state: 'current', ageMs: 15 * minute }, { state: 'none' }] });
  });

  it('keeps all eight crossing directions visible and checks both clocks', () => {
    const crossing = (crossingDisplayName: string, travelDirection: string, fields: LatestItem = {}): LatestItem =>
      ({ crossingDisplayName, travelDirection, routeTravelTime: 12, timeStamp: '11:59 AM', ...fields });
    const recent = crossing('Lincoln Tunnel', 'To NY');
    const upper = crossing('George Washington Bridge', 'ToNJ', { facilityModifier: 'Upper Level' });
    const lower = crossing('George Washington Bridge Lower Level', 'ToNY');
    const closed = crossing('Holland Tunnel', 'ToNJ', { isCrossingClosed: true, isDataAvailable: false, routeTravelTime: 0 });
    const readings = [recent, upper, lower, closed,
      crossing('Lincoln Tunnel', 'ToNJ', { timeStamp: '11:46 AM' }),
      crossing('Holland Tunnel', 'ToNY', { isDataAvailable: false })];
    const { items } = read(source('crossingTimes', readings)).crossings;
    expect(items.map(row => [row.id, row.direction, row.item])).toEqual([
      ['lincoln', 'ToNY', recent], ['lincoln', 'ToNJ', undefined],
      ['holland', 'ToNY', undefined], ['holland', 'ToNJ', closed],
      ['upper', 'ToNY', undefined], ['upper', 'ToNJ', upper],
      ['lower', 'ToNY', lower], ['lower', 'ToNJ', undefined],
    ]);
    const old = read(source('crossingTimes', readings, { receivedAt: now - 16 * minute })).crossings;
    expect(old).toMatchObject({ state: 'old', ageMs: 16 * minute });
    expect(old.items).toHaveLength(8);
    expect(old.items.every(row => row.item === undefined)).toBe(true);
  });
});

describe('road reports', () => {
  it('uses towns and named crossings in the corridor, with the Harrison and New York exceptions', () => {
    const matches = [
      road('One', '(Weehawken Twp)'),
      road('Two', '(town elsewhere) near (hAcKeNsAcK)'),
      road('Three', '(Harrison)'),
      road('Four', '(City of Orange)'),
      road('Five', '(Ridgefield Park Borough)'),
      road('Six', '(Wayne Township)'),
      road('Seven', '(Fair Lawn Boro)'),
      road('Holland Tunnel westbound', '(New York)'),
      road('Eight', 'Near the Port Authority Bus Terminal'),
      road('Nine', '(Manhattan)'),
    ];
    const other = [road('Other county', '(Harrison Twp)'), road('Another county', '(Harrison Township)'),
      road('Unknown borough', '(New York)'), road('Shared town name', '(Washington Twp)')];
    expect(read(source('activeIncidents', [...matches, ...other])).roads.items.map(item => item.title))
      .toEqual(matches.map(item => item.title));
  });

  it('does not take a neighbor state\'s town for a New Jersey one, but keeps its crossing reports', () => {
    const items = [
      road('I-684 northbound', 'NYSDOT - Region 8: Crash on I-684 northbound (Harrison)'),
      road('NYS Thruway', 'NYSTA - Statewide Ops.: snowplows near Exit 42 (Newark)'),
      road('I-95 southbound', 'ConnDOT: Crash on I-95 Southbound (Fairfield)'),
      road('Lincoln Tunnel eastbound', 'NYCDOT: Delays (New York)'),
      road('NJ 7 northbound', 'NJ DOT - STMC: Crash on NJ 7 (Kearny)'),
    ];
    expect(read(source('activeIncidents', items)).roads.items.map(item => item.title))
      .toEqual(['Lincoln Tunnel eastbound', 'NJ 7 northbound']);
  });

  it.each([[99, false], [100, true]])('treats a source holding %i items as cut: %s', (count, omitted) => {
    const elsewhere = Array.from({ length: count }, (_, index) => road(`Report ${index}`, 'NJ DOT - STMC: Crash (Trenton)'));
    const alerts = Array.from({ length: count }, () => alert('Ocean, NJ'));
    const storm = read(source('activeIncidents', elsewhere), source('nws-alerts', alerts));
    expect(storm.roads).toMatchObject({ items: [], omitted });
    expect(storm.weather).toMatchObject({ items: [], omitted });
  });

  it('orders weather first and newest within each feed, deduplicates, and ignores other feeds', () => {
    const shared = road('Shared report', '(Newark)', now - hour);
    const lastDay = road('Exactly a day old', '(Hoboken)', now - 24 * hour);
    const old = now - 24 * hour - minute;
    const { roads } = read(
      source('activeIncidents', [lastDay, shared, road('Stalled vehicle', '(Bayonne)'), road('Old incident', '(Newark)', old)]),
      source('activeWeather', [road('Older weather', '(Teaneck)', old), shared], { omitted: 3 }),
      source('activeIncidents', [road('Construction', '(Newark)')], { name: 'activeConstruction' }),
      source('activeIncidents', [road('All incidents', '(Newark)')], { name: 'incidents' }),
      source('activeIncidents', [road('Planned work', '(Newark)')], { name: 'plannedEvents' }),
    );
    expect(roads.items.map(item => item.title)).toEqual(['Shared report', 'Older weather', 'Stalled vehicle', 'Exactly a day old']);
    expect(roads.omitted).toBe(true);
    expect(roads.items[0]?.posted).toBe(now - hour);
  });
});
