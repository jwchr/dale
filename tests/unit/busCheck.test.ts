import { describe, expect, it } from 'vitest';
import { addToCell, summarize, type ArrivalEvent, type ConfidenceCell, type ConfidenceKey } from '../../src/domain/arrivalConfidence';
import { addRoadSample, lastKnownSpeeds, sampleKeyFor, lateBands, minutesLate, nearestStop, roadSpeeds, usualBand, type RoadSample } from '../../src/domain/busCheck';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LIVE_SOURCE, type LiveBusSnapshot } from '../../src/domain/liveBus';
import { departuresOn } from '../../src/domain/schedule';
import { BusCheck } from '../../src/ui/BusCheck';
import { strings } from '../../src/ui/i18n';
import { liveDataset, NOW } from '../helpers/liveBus';
import { busCheckStrings } from '../../src/ui/busCheckStrings';

// Synthetic only. 1609.344 m is one mile; a bus covering it in 3 minutes moves at 20 mph.
const MILE = 1609.344, T0 = Date.parse('2026-11-04T07:40:00-05:00');
const at = (sec: number, milesLeft: number): RoadSample => ({ observedAt: T0 + sec * 1000, meters: milesLeft * MILE });
const build = (samples: RoadSample[]) => samples.reduce<RoadSample[]>((list, s) => addRoadSample(list, s), []);

describe('road speed from official GPS', () => {
  it('measures speed now from the two newest fixes and the average over the last five minutes', () => {
    const list = build([at(0, 3), at(60, 2.75), at(120, 2.5), at(180, 2.25), at(240, 2), at(270, 1.95)]);
    const speeds = roadSpeeds(list, T0 + 280_000);
    expect(speeds.nowMph).toBe(6); // 0.05 mi in 30 s
    expect(speeds.averageMph).toBe(14); // 1.05 mi in 270 s
    expect(speeds.averageMinutes).toBe(5);
  });

  it('measures speed now from an older fix when the two newest are only seconds apart (Neon Dec02 a)', () => {
    const list = build([at(0, 2), at(30, 1.9), at(35, 1.89)]);
    expect(roadSpeeds(list, T0 + 40_000).nowMph).toBe(11); // 0.11 mi in 35 s
  });

  it('shows nothing once the newest fix is older than two minutes, so an old speed never shows', () => {
    const list = build([at(0, 3), at(60, 2.75), at(180, 2.25)]);
    expect(roadSpeeds(list, T0 + 180_000 + 120_000).averageMph).toBe(15); // 0.75 mi in 180 s
    expect(roadSpeeds(list, T0 + 180_000 + 120_001)).toEqual({});
    expect(roadSpeeds([], T0)).toEqual({});
  });

  it('waits for enough time between fixes and enough history before showing a number', () => {
    expect(roadSpeeds(build([at(0, 2), at(5, 1.99)]), T0 + 10_000)).toEqual({}); // 5 s apart: too noisy
    expect(roadSpeeds(build([at(0, 2), at(200, 1.5)]), T0 + 210_000).nowMph).toBeUndefined(); // over 3 min apart
    const short = roadSpeeds(build([at(0, 2), at(60, 1.8)]), T0 + 60_000);
    expect(short.nowMph).toBe(12);
    expect(short.averageMph).toBeUndefined(); // only one minute of history
  });

  it('reads a stopped bus as 0, small GPS wobble backwards as 0, and fixes that disagree as no speed', () => {
    expect(roadSpeeds(build([at(0, 2), at(30, 2)]), T0 + 30_000).nowMph).toBe(0);
    expect(roadSpeeds(build([at(0, 2), at(30, 2 + 40 / MILE)]), T0 + 30_000).nowMph).toBe(0);
    expect(roadSpeeds(build([at(0, 2), at(30, 2 + 100 / MILE)]), T0 + 30_000).nowMph).toBeUndefined();
    expect(roadSpeeds(build([at(0, 3), at(30, 2)]), T0 + 30_000).nowMph).toBeUndefined(); // 120 mph is not a bus
  });

  it('keeps fixes in time order, once each, and drops bad or old ones', () => {
    let list = build([at(60, 2), at(0, 2.5), at(60, 1)]);
    expect(list.map(s => s.observedAt - T0)).toEqual([0, 60_000]);
    expect(list[1]!.meters).toBe(2 * MILE);
    list = addRoadSample(list, { observedAt: T0 + 90_000, meters: Number.NaN });
    list = addRoadSample(list, { observedAt: T0 + 90_500, meters: -1 });
    expect(list).toHaveLength(2);
    list = addRoadSample(list, at(60 + 8 * 60, 0.5));
    expect(list.map(s => s.observedAt - T0)).toEqual([60_000, 540_000]); // anything over 8 min older than the newest is gone
  });
});

describe('lateness', () => {
  it('rounds minutes late or early against the timetable', () => {
    expect(minutesLate(T0 + 89_000, T0)).toBe(1);
    expect(minutesLate(T0 - 150_000, T0)).toBe(-2);
    expect(minutesLate(T0 + 20_000, T0)).toBe(0);
  });

  const key: ConfidenceKey = { route: '165', direction: 0, stopId: '1', schedMinute: 7 * 60 + 40, dayType: 'weekday' };
  const event = (day: number, delaySeconds: number): ArrivalEvent => {
    const serviceDate = `202611${String(day).padStart(2, '0')}`;
    return { key, serviceDate, arrivedAt: Date.parse(`2026-11-${String(day).padStart(2, '0')}T07:40:00-05:00`) + delaySeconds * 1000, delaySeconds };
  };
  const answerFor = (delays: number[]) => {
    const cell = delays.map((d, i) => event(i + 1, d)).reduce<ConfidenceCell | undefined>((c, e) => addToCell(c, e), undefined);
    return summarize(cell, key, 'test');
  };

  it('groups measured arrivals: early and under 5 min, 5-10, 10-15, and 15 or more', () => {
    const answer = answerFor([-600, -60, 0, 299, 300, 599, 600, 899, 900, 3600]);
    if (answer.state !== 'ready') throw new Error('expected a ready answer');
    expect(lateBands(answer)).toEqual({ onTime: 4, five: 2, ten: 2, fifteen: 2 });
  });

  it('names the group holding the middle trip, or says it varies', () => {
    // The group holding the middle trip, and only when it holds more than half (roadmap G6).
    expect(usualBand({ onTime: 3, five: 5, ten: 1, fifteen: 0 })).toBe('five');
    expect(usualBand({ onTime: 0, five: 0, ten: 1, fifteen: 4 })).toBe('fifteen');
    expect(usualBand({ onTime: 6, five: 1, ten: 1, fifteen: 2 })).toBe('onTime');
    expect(usualBand({ onTime: 2, five: 2, ten: 2, fifteen: 2 })).toBe('varies');
    // The largest group alone is not "usual": 4 of 10 on time while 6 run late.
    expect(usualBand({ onTime: 4, five: 3, ten: 0, fifteen: 3 })).toBe('varies');
    expect(usualBand({ onTime: 5, five: 0, ten: 0, fifteen: 5 })).toBe('varies');
    expect(usualBand({ onTime: 0, five: 0, ten: 0, fifteen: 0 })).toBe('varies');
  });

  it('says not enough days yet below the minimum', () => {
    const answer = answerFor([0, 60]);
    expect(answer.state).toBe('insufficient');
  });
});

describe('bus check wording', () => {
  it('says the same things in English and Spanish', () => {
    const { en, es } = busCheckStrings;
    expect(Object.keys(es).sort()).toEqual(Object.keys(en).sort());
    expect([en.away(0), en.away(4), es.away(4)]).toEqual(['Due now', '4 min away', 'A 4 min']);
    expect([en.late(1), en.late(-2), en.late(0)]).toEqual(['Coming · about 1 min late', 'Coming · about 2 min early', 'Coming · on time']);
    expect([en.noGpsFor(0), en.noGpsFor(3), es.noGpsFor(3)]).toEqual(['No GPS for under a minute', 'No GPS for 3 min', 'Sin GPS por 3 min']);
    expect(en.byRoad('1.4')).toBe('1.4 mi by road');
  });

  it('counts recorded trips with the right singular or plural', () => {
    const { en, es } = busCheckStrings;
    expect(en.notEnoughHelp(1, 5)).toBe('Dale has recorded 1 trip of this bus so far. After 5, it will show how late it usually is.');
    expect(en.notEnoughHelp(0, 5)).toContain('recorded 0 trips');
    expect(en.notEnoughHelp(3, 5)).toContain('recorded 3 trips');
    expect(es.notEnoughHelp(1, 5)).toBe('Dale ha registrado 1 viaje de este autobús hasta ahora. Después de 5, mostrará qué tan tarde suele llegar.');
    expect(es.notEnoughHelp(3, 5)).toContain('registrado 3 viajes');
  });
});

describe('last known spot and speed once GPS goes quiet', () => {
  it('keeps the speeds as they were at the newest fix, long after live speed is withheld', () => {
    const list = build([at(0, 3), at(60, 2.6667), at(120, 2.3333), at(180, 2)]);
    const later = T0 + 60 * 60_000;
    expect(roadSpeeds(list, later)).toEqual({});
    expect(lastKnownSpeeds(list)).toEqual(roadSpeeds(list, T0 + 180_000));
    expect(lastKnownSpeeds(list).nowMph).toBe(20);
    expect(lastKnownSpeeds([])).toEqual({});
  });
  it('Neon #368: a speed from long before the last spot is not shown beside it', () => {
    const list = build([at(0, 3), at(60, 2.6667), at(120, 2.3333), at(180, 2)]);
    expect(lastKnownSpeeds(list, T0 + 180_000 + 60_000).nowMph).toBe(20); // spot 1 min after the speed: kept, labelled with its own time
    expect(lastKnownSpeeds(list, T0 + 180_000 + 12 * 60_000)).toEqual({}); // spot 12 min later (off route): not measured
  });
  it('CodeRabbit #368: a newly locked bus never inherits another vehicle\'s samples or last spot', () => {
    expect(sampleKeyFor('T1@0', 'bus-A', undefined)).toBe('T1@0#bus-A');
    expect(sampleKeyFor('T1@0', 'bus-A', 'bus-A')).toBe('T1@0#bus-A'); // locking the bus already shown keeps its data
    expect(sampleKeyFor('T1@0', 'bus-A', 'bus-B')).not.toBe(sampleKeyFor('T1@0', 'bus-A', 'bus-A'));
    expect(sampleKeyFor('T1@0', 'bus-A', 'bus-B')).not.toBe(sampleKeyFor('T1@0', 'bus-B', 'bus-B'));
    expect(sampleKeyFor('T1@0', undefined, 'bus-B')).not.toBe(sampleKeyFor('T1@0', undefined, undefined));
  });
  it('names the nearest stop only when the last fix is close to it', () => {
    const stops = [{ name: 'A', lat: 40.9, lon: -74.1 }, { name: 'B', lat: 40.91, lon: -74.1 }];
    expect(nearestStop(stops, { lat: 40.9095, lon: -74.1 })?.name).toBe('B');
    expect(nearestStop(stops, { lat: 41.0, lon: -74.1 })).toBeUndefined();
    expect(nearestStop([], { lat: 40.9, lon: -74.1 })).toBeUndefined();
  });
  it('says plainly that these are the last reported values, in both languages', () => {
    const en = busCheckStrings.en, es = busCheckStrings.es;
    expect(en.lastSeenNear('Main St', '1:12 PM')).toBe('Last seen near Main St · 1:12 PM');
    expect(es.lastSeenNear('Main St', '1:12 PM')).toBe('Visto por última vez cerca de Main St · 1:12 PM');
    expect([en.lastSpeed, es.lastSpeed, en.mapLastSeen, es.mapLastSeen].every(Boolean)).toBe(true);
  });
});

it('announces the prediction and GPS state once while the visible GPS age keeps changing', () => {
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' }).find(d => d.tripId === 'T1')!;
  const observedAt = NOW - 12_000;
  const feed = { state: 'ok' as const, timestamp: observedAt };
  const snapshot: LiveBusSnapshot = {
    v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, tripInstanceId: dep.tripInstanceId,
    vehicles: feed, updates: feed, updatedAt: observedAt, skippedStops: [],
    observations: [{ tripInstanceId: dep.tripInstanceId, vehicleId: 'fixture-bus', observedAt, lat: 40.9, lon: -74 }],
    predictions: [{ stopIndex: dep.stopIndex, observedAt, at: NOW + 5 * 60_000, kind: 'departure' }],
  };
  for (const lang of ['en', 'es'] as const) {
    const render = (now: number, evidence: LiveBusSnapshot) => renderToStaticMarkup(createElement(BusCheck, {
      ds: liveDataset, dep, toStopId: '3', lang, t: strings[lang], now, api: 'https://dale-live.test.workers.dev',
      routeBadge: null, place: 'Destination', stopName: 'Boarding Stop', locked: true, lockedVehicleId: 'fixture-bus',
      lockedLive: { state: 'available', snapshot: evidence },
    }));
    const readStatus = (markup: string) => /role="status"[^>]*>([^<]*)<\/p>/.exec(markup)?.[1];
    const first = render(NOW, snapshot), later = render(NOW + 31_000, snapshot);
    expect(readStatus(first)).toContain(busCheckStrings[lang].heartLive);
    expect(readStatus(later)).toBe(readStatus(first));
    expect(first).toContain(busCheckStrings[lang].gpsLive(12));
    expect(later).toContain(busCheckStrings[lang].gpsLive(43));
    expect(readStatus(render(NOW + 31_000, { ...snapshot, observations: [] }))).toContain(busCheckStrings[lang].heartQuiet);
    // NJ Transit's second feed gives no time, so its age says it counts from receipt (Codex, #546).
    const second = render(NOW, { ...snapshot, observations: snapshot.observations.map(o => ({ ...o, via: 'busdv2' as const })) });
    expect(second).toContain(busCheckStrings[lang].gpsReceived(12));
    expect(second).not.toContain(busCheckStrings[lang].gpsLive(12));
  }
});

it('shows the map straight away, with no Show the map button', () => {
  const dep = departuresOn(liveDataset, { stopId: '2', date: '20261104' }).find(d => d.tripId === 'T1')!;
  for (const lang of ['en', 'es'] as const) {
    const t = strings[lang];
    const html = renderToStaticMarkup(createElement(BusCheck, { ds: liveDataset, dep, toStopId: '3', lang, t, now: NOW, api: undefined,
      routeBadge: null, place: 'Destination', stopName: 'Boarding Stop' }));
    expect(html).toContain('class="bus-check-map"');
    expect(html).not.toContain(t.progress.showMap);
    expect(html).not.toContain('aria-expanded');
  }
});
