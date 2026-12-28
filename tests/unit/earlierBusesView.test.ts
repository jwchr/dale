import { earlierBusStrings } from '../../src/ui/earlierBusStrings';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { EarlierBuses, earlierRows, followTitle, JUST_LEFT_MS } from '../../src/ui/EarlierBuses';
import { strings } from '../../src/ui/i18n';
import { lockableTrips } from '../../src/domain/schedule';
import type { EarlierAnswer, EarlierBus } from '../../src/domain/earlierBuses';
import type { Departure } from '../../src/domain/types';
import { liveDataset as ds, NOW } from '../helpers/liveBus';

const schedule = lockableTrips(ds, { stopId: '1', routeIds: ['10', '11'], directionId: 0 }, NOW)
  .filter((d): d is Departure => d.stopIndex !== null);
const local = schedule.find(d => d.tripId === 'T1')!;
const record: EarlierBus = {
  route: '165', direction: 0, stop: { scheduledAt: local.departs,
    evidence: { at: NOW - 20_000, sourceAt: NOW - 20_000, kind: 'gps', minutesLate: 20 } }, portAuthority: null,
};
const history: EarlierAnswer[] = [{
  v: 1, query: { route: '165', direction: 0, stop: '1' }, generatedAt: NOW,
  coverageStart: NOW - 60_000, through: NOW, gap: false, items: [record],
}];

it('merges history once and sorts the full schedule by latest departure evidence', () => {
  const rows = earlierRows(schedule, history, NOW);
  expect(rows[0]).toBe(record);
  expect(rows.filter(r => r.stop.scheduledAt === local.departs)).toHaveLength(1);
  const overnight = schedule.find(d => d.tripId === 'T2' && d.departs < NOW)!;
  expect(rows).toContainEqual(expect.objectContaining({ order: overnight.departs, stop: { scheduledAt: overnight.departs, evidence: null } }));
  expect(rows.every(r => (r.stop.scheduledAt ?? 0) < NOW)).toBe(true);
});

it('orders timetable rows newest first and groups identical route, direction and time', () => {
  const rows = earlierRows([...schedule, { ...local, tripId: 'duplicate' }], [], NOW);
  expect(rows.filter(r => r.stop.scheduledAt === local.departs)).toHaveLength(1);
  const times = rows.map(r => r.stop.scheduledAt);
  expect(times).toEqual([...times].sort((a, b) => b! - a!));
});

it('keeps a published time when it coincides with an interpolated time', () => {
  const rows = earlierRows([{ ...local, estimated: true }, local], [], NOW);
  expect(rows.map(r => r.stop.scheduledAt)).toEqual([local.departs]);
});

it('keeps an interpolated stop time out of the exact-match field and excludes a departure exactly at now', () => {
  expect(earlierRows([{ ...local, estimated: true }], [], NOW)[0]?.stop.scheduledAt).toBeNull();
  expect(earlierRows([{ ...local, departs: NOW }], [], NOW)).toEqual([]);
});

for (const lang of ['en', 'es'] as const) {
  it(`shows a single timetable summary without history and hides it before the first trip (${lang})`, () => {
    const render = (now: number) => renderToStaticMarkup(createElement(EarlierBuses, {
      ds, stop: '1', routeIds: ['10'], direction: 0, lang, now, onOpen: () => {},
    }));
    const s = strings[lang].earlierBuses, SOON = local.departs + JUST_LEFT_MS;
    const chasing = (now: number) => renderToStaticMarkup(createElement(EarlierBuses, {
      ds, stop: '1', routeIds: ['10'], direction: 0, lang, now, onOpen: () => {}, onChase: () => {},
    }));
    expect(render(SOON)).toContain(s.justLeft);
    expect(render(SOON)).toContain(s.noGps);
    expect(render(SOON)).not.toContain(s.scheduledLeft);
    // Neon Dec02 a: a schedule-only card still names its timetable source.
    expect(render(SOON)).toMatch(new RegExp(`${s.demoSchedule}|${s.scheduleSource}`));
    expect(render(SOON)).not.toContain(s.chase);
    expect(chasing(SOON)).toContain(s.chase);
    expect(render(SOON)).not.toContain(s.title);
    // Ten minutes on it has not "just left": the red card and its Chase button come down, and the list of today's buses stays.
    for (const later of [SOON + 60_000, NOW]) {
      expect(chasing(later)).not.toContain(s.justLeft);
      expect(chasing(later)).not.toContain(s.chase);
      expect(chasing(later)).toContain(s.seeAll);
    }
    expect(render(Date.parse('2026-11-02T00:02:00-05:00'))).toBe('');
  });

  // Codex, #679: a stop time Dale filled in is never shown, but its card must come down after ten minutes too.
  it(`takes the red card down for a stop with only an estimated time (${lang})`, () => {
    const filled = structuredClone(ds), s = strings[lang].earlierBuses, SOON = local.departs + JUST_LEFT_MS;
    for (const trip of filled.trips) trip.estimated = [0, 1, 2];
    const render = (now: number) => renderToStaticMarkup(createElement(EarlierBuses, {
      ds: filled, stop: '1', routeIds: ['10'], direction: 0, lang, now, onOpen: () => {},
    }));
    expect(render(SOON)).toContain(s.justLeft);
    expect(render(SOON)).toContain(s.unknown);
    expect(render(SOON + 60_000)).not.toContain(s.justLeft);
    expect(render(SOON + 60_000)).toContain(s.seeAll);
  });

  it(`uses the route label once and preserves the agency destination (${lang})`, () => {
    expect(followTitle(ds, strings[lang], local)).toBe(strings[lang].earlierBuses.to('165', 'New York'));
    expect(followTitle(ds, strings[lang], { ...local, pattern: { ...local.pattern, headsign: 'New York via Boulevard' } }))
      .toBe(strings[lang].earlierBuses.to('165', 'New York via Boulevard'));
    expect(followTitle(ds, strings[lang], { ...local, pattern: { ...local.pattern, headsign: '' } }))
      .toBe(strings[lang].earlierBuses.to('165', 'Port Authority Bus Terminal'));
  });
}

it('Spanish earlier-bus times use "la" for 1 o\'clock and "las" otherwise (Neon Dec02 a)', () => {
  expect(earlierBusStrings.es.leftStopAt('1:05 p. m.')).toBe('visto en tu parada a la 1:05 p. m.');
  expect(earlierBusStrings.es.leftStopAt('11:05 a. m.')).toBe('visto en tu parada a las 11:05 a. m.');
});
