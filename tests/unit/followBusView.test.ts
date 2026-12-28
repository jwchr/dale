import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { demoDataset } from '../../src/data/demo';
import { createBusSession, reduceBusSession } from '../../src/domain/busLock';
import { lockableTrips, tripStopTimes } from '../../src/domain/schedule';
import type { Departure } from '../../src/domain/types';
import { FollowStops } from '../../src/ui/FollowBus';

const ds = demoDataset;
const now = Date.parse('2026-11-04T07:20:00-05:00');
const dep = lockableTrips(ds, { stopId: 'D2', routeIds: ['R165'], directionId: 0 }, now)
  .find((d): d is Departure => d.tripInstanceId === 'L0-WKDY-420@20261104' && d.stopIndex !== null)!;
const origin = { index: dep.stopIndex, bus: {
  route: '165', direction: 0 as const, stop: { scheduledAt: dep.departs, evidence: null }, portAuthority: null,
} };
const following = createBusSession({ ...dep, stopIndex: null }, now);
const waitAt = (index: number, session = following) => {
  const boarding = { ...dep, stopIndex: index, departs: tripStopTimes(ds, dep)[index]!.at };
  return reduceBusSession(session, { type: 'choose_stop', departure: boarding, now });
};
const reportAt = (index: number, session = following, source: 'official' | 'demo' = 'official') =>
  reduceBusSession(session, { type: 'observation', source, receivedAt: now,
    obs: { tripInstanceId: dep.tripInstanceId, vehicleId: 'synthetic-bus', observedAt: now - 5_000,
      lat: 40.86, lon: -74.03, stopCall: { status: 'stopped_at', stopIndex: index, stopId: dep.pattern.stopIds[index]! } },
  });
const render = (session: typeof following, lang: 'en' | 'es' = 'en') =>
  renderToStaticMarkup(createElement(FollowStops, { ds, dep, session, lang, now, live: undefined, origin, onChooseStop: () => {}, onDrive: () => {} }));

it('offers the original stop when an official report places the bus upstream', () => {
  const upstream = render(reportAt(0));
  expect(upstream).toContain('The bus is still coming to Maple Ave');
  expect(upstream).toContain('NJ Transit report · 5 sec ago');
  expect(upstream).toMatch(/Intercept.*Maple Ave/);
  const simulated = render(reportAt(0, following, 'demo'));
  // When it left is known already, so the screen does not say it again (Jeff, Dec 28, 2026).
  expect(simulated).not.toMatch(/left/i);
  expect(simulated).not.toContain('The bus is still coming');
});

it('shows an official passed report in Spanish and offers stops beyond the actual call', () => {
  const passed = render(reportAt(2, waitAt(1)), 'es');
  expect(passed).toContain('El autobús ya pasó Maple Ave');
  expect(passed).toContain('Informe de NJ Transit · hace 5 s');
  expect(passed).not.toContain('Oak St');
  expect(passed).toMatch(/Interceptar.*Park/);
  expect(passed).toContain('Port Authority Bus Terminal');
});

it('marks a reported final stop and leaves no wait action there', () => {
  const atTerminal = render(reportAt(4));
  expect(atTerminal).toContain('Reported at final stop Port Authority Bus Terminal');
  expect(atTerminal).not.toContain('Intercept');
});

it('never offers a stop the bus has left by its own GPS, before the rider has a stop of their own', () => {
  const reached = (vehicleId: string) => render({ ...reportAt(0),
    gpsPass: { vehicleId, reached: 2, at: now - 60_000, observedAt: now - 5_000, carry: [now - 5_000, 2.4, 2] } });
  const left = reached('synthetic-bus');
  expect(left).not.toContain('The bus is still coming');
  expect(left).not.toMatch(/Intercept[^<]*<[^>]*>[^<]*Maple Ave/);
  expect(left).not.toContain('Oak St');
  expect(left).toMatch(/Intercept.*Park/);
  // Another bus's progress says nothing about this one.
  expect(reached('other-bus')).toBe(render(reportAt(0)));
  expect(reached('other-bus')).toContain('Oak St');
});
