import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, expect, it, vi } from 'vitest';
import { stopBounds } from '../../src/domain/cityStops';
import { alightingStopFor, nearbyStops, reaches, searchStops } from '../../src/domain/direction';
import type { GatePosting } from '../../src/domain/gate';
import { nyNowCandidates, nyNowDepartures, nyNowOptions, nyNowWindow } from '../../src/domain/nyNow';
import { departuresOn } from '../../src/domain/schedule';
import { DepartureGateCard } from '../../src/ui/App';
import { NyNowCard } from '../../src/ui/NyNow';
import { StopChoice } from '../../src/ui/StopChoice';
import { displayStopName, strings } from '../../src/ui/i18n';
import { NY_DATE, NY_NOW, NY_ORIGIN, nyDataset, nyTrip } from '../helpers/nyNow';

// App initializes its schedule source from the browser's query string at import time.
vi.hoisted(() => vi.stubGlobal('location', { search: '' }));
afterAll(() => vi.unstubAllGlobals());

function fixture() {
  const ds = nyDataset(2, [nyTrip('pabt-out', [8, 45], 'express'), nyTrip('gwb-out', [10, 35], 'bridge-out'),
    nyTrip('gwb-back', [50, 75], 'bridge-back'), nyTrip('pabt-back', [50, 75], 'pabt-back')]);
  ds.patterns = ds.patterns.filter(p => p.id !== 'local');
  ds.routes.push({ id: 'r171', shortName: '171', longName: 'Synthetic bridge route' });
  ds.stops.find(s => s.id === 'pabt')!.lat = NY_ORIGIN.lat;
  ds.stops.find(s => s.id === 'pabt')!.lon = NY_ORIGIN.lon;
  ds.stops.push(
    { id: 'gwb-a', name: 'GW BRIDGE BUS TERMINAL', terminal: 'GWB', ...NY_ORIGIN },
    { id: 'gwb-b', name: 'GW BRIDGE BUS TERMINAL', terminal: 'GWB', ...NY_ORIGIN },
  );
  ds.patterns.push(
    { id: 'bridge-out', routeId: 'r171', directionId: 1, headsign: '171 NEW YORK GW BRIDGE BUS STATION', stopIds: ['stop-1', 'gwb-a'] },
    { id: 'bridge-back', routeId: 'r171', directionId: 0, headsign: '171 EXAMPLE TOWN', stopIds: ['gwb-b', 'stop-1'] },
    { id: 'pabt-back', routeId: 'r164', directionId: 1, headsign: '164 EXAMPLE TOWN', stopIds: ['pabt', 'stop-0'] },
  );
  return ds;
}

it('finds New York-bound service to both terminals and groups only platforms of the same station', () => {
  const ds = fixture();
  ds.patterns.push({ ...ds.patterns.find(p => p.id === 'bridge-back')!, id: 'bridge-back-a', stopIds: ['gwb-a', 'stop-1'] });
  const bounds = stopBounds(ds);
  expect([...bounds.get('stop-1')!].map(bound => strings.en.bound[bound])).toEqual(['To New York']);
  expect([...bounds.get('stop-0')!]).toEqual(['ny']);
  expect([...bounds.get('gwb-b')!]).toEqual(['nj']);
  const terminalGroups = nearbyStops(ds, NY_ORIGIN, 500, Infinity).filter(row => row.stop.terminal);
  expect(terminalGroups.map(row => row.stopIds)).toEqual([['gwb-a', 'gwb-b'], ['pabt']]);
  expect(reaches(ds, 'gwb-a', 'stop-1', ['r171'])).toBe(true);
  expect(reaches(ds, 'pabt', 'stop-1', ['r171'])).toBe(false);
});

it('excludes bridge trips without an allowed drop-off from New York directions and search', () => {
  const ds = fixture();
  ds.patterns.find(p => p.id === 'bridge-out')!.noDropOff = [1];
  expect(stopBounds(ds).get('stop-1')?.has('ny')).toBe(false);
  expect(nyNowCandidates(ds, NY_ORIGIN).lines).toEqual(['164']);
  expect(nyNowDepartures(ds, ['stop-1'], nyNowWindow('now', NY_NOW)!, new Set(['171']))).toEqual([]);
});

it.each([
  ['en', 'Arrives at George Washington Bridge Bus Station', 'Arrives at Port Authority', 'George Washington Bridge Bus Station'],
  ['es', 'Llega a la Terminal de Autobuses del Puente George Washington', 'Llega a Port Authority', 'Terminal de Autobuses del Puente George Washington'],
] as const)('counts both trips and renders their scheduled arrival stations in %s', (lang, gwbLabel, pabtLabel, station) => {
  const ds = fixture(), t = strings[lang];
  const nearby = nyNowCandidates(ds, NY_ORIGIN);
  expect(nearby.lines).toEqual(['164', '171']);
  const window = nyNowWindow('now', NY_NOW)!;
  const departures = nyNowDepartures(ds, nearby.stops.map(stop => stop.id), window, new Set(nearby.lines));
  const options = nyNowOptions(departures, window);
  expect(options.map(option => [option.dep.tripId, option.terminalStopId, option.query.toStopIndex])).toEqual([
    ['gwb-out', 'gwb-a', 1], ['pabt-out', 'pabt', 1],
  ]);
  const html = options.map(option => renderToStaticMarkup(createElement(NyNowCard, {
    ds, t, lang, now: NY_NOW, badge: () => null, option, stop: 'Example Avenue', color: '#fff', fastest: false,
    home: false, open: false, isTomorrow: () => false, onToggle: () => {},
  })));
  expect(html[0]).toContain(gwbLabel);
  expect(html[0]).not.toContain('Port Authority');
  // The sign names the station once; NJ Transit's English sign text is not repeated under it (Neon #424 P3.3).
  expect(html[0]).not.toMatch(/GW BRIDGE BUS STATION/i);
  expect(html[1]).toContain(pabtLabel);
  const stop = ds.stops.find(stop => stop.id === 'stop-1')!;
  expect(renderToStaticMarkup(createElement(StopChoice, { ds, stop, t, onPick: () => {} }))).toContain(station);
});

it.each(['en', 'es'] as const)('keeps the Port Authority gate and ticket warning off GWB departures in %s', lang => {
  const ds = fixture(), t = strings[lang];
  const render = (stopId: string) => {
    const [dep] = departuresOn(ds, { stopId, date: NY_DATE });
    const postings: GatePosting[] = [{ tripInstanceId: dep!.tripInstanceId, boardingIndex: 0, ageMs: 0,
      gate: '301', observedAt: NY_NOW, source: 'njt-departurevision' }];
    return renderToStaticMarkup(createElement(DepartureGateCard, { ds, dep: dep!, postings, lang, t }));
  };
  expect(render('gwb-b')).toBe('');
  const pabt = render('pabt');
  expect(pabt).toContain(t.gateTitle);
  expect(pabt).toContain(t.ticketWarning.replaceAll('&', '&amp;'));
  expect(pabt).toContain('301');
});

it('gives a Sunday bus on a Friday Christmas its Sunday gate', () => {
  const ds = fixture(), date = '20261225';
  ds.calendars = { daily: { days: [false, false, false, false, false, false, true], start: '20261223', end: '20270122', added: [date], removed: [] } };
  ds.publishedGates = { source: 'Synthetic', effective: '20260101', rules: [
    { service: 'local', dayTypes: ['weekday'], gate: '111', fromMin: 0, toMin: 1439 }, { service: 'local', dayTypes: ['sunday'], gate: '222', fromMin: 0, toMin: 1439 }] };
  const [dep] = departuresOn(ds, { stopId: 'pabt', date });
  const html = renderToStaticMarkup(createElement(DepartureGateCard, { ds, dep: dep!, postings: [], lang: 'en', t: strings.en }));
  expect(html).toContain('222');
  expect(html).not.toContain('111');
});

it('never sends a rider to a GWB platform where the bus lets no one off (CodeRabbit #424)', () => {
  const ds = fixture(), p = ds.patterns.find(p => p.id === 'bridge-out')!;
  // A platform the bus does not call at counts as the same station.
  expect(alightingStopFor(ds, 'stop-1', 'gwb-b', ['r171'])?.id).toBe('gwb-b');
  expect(reaches(ds, 'stop-1', 'gwb-b', ['r171'])).toBe(true);
  // A platform it calls at without drop-off is refused; the rider is sent to the platform that allows it.
  p.stopIds = ['stop-1', 'gwb-b', 'gwb-a']; p.noDropOff = [1];
  expect(reaches(ds, 'stop-1', 'gwb-b', ['r171'])).toBe(false);
  expect(alightingStopFor(ds, 'stop-1', 'gwb-b', ['r171'])?.id).toBe('gwb-a');
  expect(reaches(ds, 'stop-1', 'gwb-a', ['r171'])).toBe(true);
});

it.each([['en', 'bus station'], ['es', 'puente washington']] as const)('finds GWB by the name the rider sees in %s (CodeRabbit #424)', (lang, q) => {
  const ds = fixture(), shown = (s: Parameters<typeof displayStopName>[0]) => displayStopName(s, strings[lang]);
  expect(searchStops(ds, q, 20, shown).map(s => s.id)).toEqual(['gwb-a', 'gwb-b']);
  expect(searchStops(ds, 'gw bridge', 20, shown).map(s => s.id)).toEqual(['gwb-a', 'gwb-b']); // The feed name still works.
});
