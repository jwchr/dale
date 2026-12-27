import bindings from 'gtfs-realtime-bindings';
import { expect, it } from 'vitest';
import {
  LIVE_TRAINS_MAX, LIVE_TRAINS_MAX_BYTES, LIVE_TRAINS_SOURCE, parseLiveTrains, unavailableTrains,
} from '../../src/domain/liveTrains';
import { readSavedTrainUpdates, readTrainUpdates } from '../../worker/live-trains';
import { binaryFeed, NOW } from '../helpers/liveBus';

type Stop = bindings.transit_realtime.TripUpdate.IStopTimeUpdate;
const { SKIPPED, NO_DATA } = bindings.transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship;
const { CANCELED, DELETED } = bindings.transit_realtime.TripDescriptor.ScheduleRelationship;
const date = '20261104';
const stop = (delay = 65, seconds = 180, at = NOW): Stop => ({ stopId: '901', departure: { time: at / 1000 + seconds, delay } });
const train = (id = '00091', stops: Stop[] = [stop()], routeId = '10', startDate = date, canceled = false) => ({
  id, tripUpdate: {
    trip: { startDate, routeId, ...(canceled && { scheduleRelationship: CANCELED }), tripId: 'private-trip-id' },
    vehicle: { id: 'private-vehicle-id' }, stopTimeUpdate: stops,
  },
});
const read = (rows: bindings.transit_realtime.IFeedEntity[], header: Record<string, unknown> = {}) =>
  readTrainUpdates(binaryFeed(rows, { timestamp: NOW / 1000, ...header }), NOW);

it('reports only train numbers, times and delays, cancelled trains and skipped stops, leaving out tracks and lines', () => {
  const packet = read([train('00091', [
    { ...stop(-30), arrival: { time: NOW / 1000 + 120, delay: -45 }, stopTimeProperties: { stopHeadsign: 'Track:4B', assignedStopId: 'private-assignment' } },
    { stopId: '902', arrival: { time: NOW / 1000 - 30, delay: 0 }, stopTimeProperties: { stopHeadsign: 'Train crew note' } },
    { stopId: '903', departure: { delay: 112 } },
  ]), train('0092', [], '14', date, true)]);
  expect(packet).toEqual({
    v: 1, source: LIVE_TRAINS_SOURCE, state: 'live', receivedAt: NOW, feedAt: NOW,
    trains: [
      { n: '92', d: date, s: [], x: true },
      { n: '91', d: date, s: [['901', 180, -30], ['902', -30, 0], ['903', null, 112]] },
    ],
  });
  expect(readSavedTrainUpdates(packet)).toEqual(packet);
});

it('calls exactly 99 minutes unknown, and keeps the delays beside it', () => {
  expect(read([train('91', [stop(5939), stop(5940), stop(5941), { stopId: '903', departure: { delay: 5940 } }])])?.trains[0]?.s)
    .toEqual([['901', 180, 5939], ['901', null, null], ['901', 180, 5941], ['903', null, null]]);
});

it('finds the 99 minutes with no delay given, and on either side of a stop', () => {
  const at = NOW / 1000;
  const packet = read([train('91', [
    { stopId: '901', arrival: { time: at + 60, scheduledTime: at + 60 - 5940 } },
    { stopId: '902', arrival: { delay: 5940 }, departure: { time: at + 120, delay: 30 } },
    { stopId: '903', arrival: { time: at + 180, delay: 30 }, departure: { time: at + 180, scheduledTime: at + 180 - 5940 } },
    { stopId: '904', arrival: { time: at + 240, scheduledTime: at + 240 - 5939 } },
  ])]);
  expect(packet?.trains[0]?.s).toEqual([['901', null, null], ['902', null, null], ['903', null, null], ['904', 240, null]]);
  expect(parseLiveTrains({ ...packet, trains: [{ n: '91', d: date, s: [['901', 180, 5940]] }] })).toBeUndefined();
});

it('leaves out a train NJ Transit removed, rather than calling it cancelled', () => {
  const removed = train('92');
  const packet = read([train('91'), { ...removed, tripUpdate: { ...removed.tripUpdate, trip: { ...removed.tripUpdate.trip, scheduleRelationship: DELETED } } }]);
  expect(packet?.trains.map(({ n }) => n)).toEqual(['91']);
  expect(packet?.omitted).toBe(1);
});

it('keeps the positions of malformed and skipped stops, and calls a stop skipped only when NJ Transit gives its time', () => {
  const packet = read([train('91', [
    { arrival: { time: NOW / 1000 + 20, delay: 999 } },
    { stopId: 'bad id', departure: { time: NOW / 1000 + 30 } },
    { stopId: '902', departure: { time: -1, delay: 999 } },
    { stopId: '903', departure: { time: NOW / 1000 + 180 } },
    { ...stop(), stopId: '904', scheduleRelationship: SKIPPED },
    { ...stop(), stopId: '905', scheduleRelationship: NO_DATA },
    { stopId: '907', scheduleRelationship: SKIPPED }, { stopId: '908', arrival: { time: 0 }, scheduleRelationship: SKIPPED },
    { stopId: '909', arrival: { time: NOW / 1000 + 9 }, scheduleRelationship: SKIPPED }, { ...stop(), stopId: undefined, scheduleRelationship: SKIPPED },
    { stopId: '906', departure: { time: 0 }, arrival: { time: NOW / 1000 + 300, delay: -15 } },
  ])]);
  expect(packet?.trains[0]?.s).toEqual([
    [null, null, null], [null, null, null], ['902', null, null], ['903', 180, null],
    ['904', null, null, true], ['905', null, null], ['907', null, null], ['908', null, null],
    ['909', null, null, true], [null, null, null], ['906', 300, -15],
  ]);
  expect(readSavedTrainUpdates(packet)).toEqual(packet);
});

it('counts invalid trains and drops every duplicate without affecting the same number on another date', () => {
  const packet = read([
    train('00091'), train('091', [], '14'), train('91'), train('91', [stop()], '10', '20261103'),
    train('0092'), train('92', [], 'unknown'), train('93', [], 'unknown'), train('abc'), train('123456'),
    train('94', [], '10', '20260230'), train('95', [], '10', ''), { ...train('96'), isDeleted: true },
  ]);
  expect(packet?.trains.map(({ n, d }) => [n, d])).toEqual([['91', '20261103']]);
  expect(packet?.omitted).toBe(11);
});

it('treats zero as unknown for PRIN and an entirely zero-only line with three distinct running trains', () => {
  const packet = read([
    train('91', [stop(0)], '15'),
    train('92', [stop(0)], '10'), train('93', [stop(0)], '10'), train('94', [stop(0)], '10'),
    train('95', [stop(0)], '11'), train('96', [stop(0)], '11'), train('97', [stop(90)], '11', date, true),
    train('98', [stop(0)], '14'), train('99', [stop(0)], '14'), train('100', [stop(1)], '14'),
    train('101', [stop(0)], '7'), train('102', [stop(0)], '7'), train('103', [{ stopId: '906' }], '7'),
  ]);
  const delays = new Map(packet?.trains.map(train => [train.n, train.s[0]?.[2]]));
  expect(packet?.trains[0]).toEqual({ n: '97', d: date, s: [], x: true });
  expect([...delays]).toEqual(expect.arrayContaining([
    ['91', null], ['92', null], ['93', null], ['94', null], ['95', 0], ['96', 0],
    ['98', 0], ['99', 0], ['100', 1], ['101', 0], ['102', 0], ['103', null],
  ]));
});

it('keeps every PRIN delay once one of them is not zero', () => {
  const packet = read([train('91', [stop(120)], '15'), train('92', [stop(0)], '15')]);
  expect(packet?.trains.map(train => train.s[0]?.[2])).toEqual([120, 0]);
});

it('a removed row says nothing about its line, even when it is also marked cancelled', () => {
  const packet = read([train('91', [stop(0)], '15'), { ...train('92', [], '15', date, true), isDeleted: true }]);
  expect(packet?.trains).toEqual([{ n: '91', d: date, s: [['901', 180, null]] }]);
  expect(packet?.omitted).toBe(1);
});

it('does not infer zero-only from only the departure, or count canceled or duplicate trains toward three', () => {
  const packet = read([
    train('91', [stop(0)], '10'), train('92', [stop(0)], '10'),
    train('93', [{ ...stop(0), arrival: { delay: 80 } }], '10'),
    train('94', [stop(0)], '11'), train('95', [stop(0)], '11'), train('96', [stop()], '11', date, true),
    train('97', [stop(0)], '14'), train('98', [stop(0)], '14'), train('99', [stop(0)], '14'), train('099', [stop(0)], '14'),
  ]);
  expect(packet?.trains.filter(train => !train.x).map(train => train.s[0]?.[2])).toEqual(Array(7).fill(0));
});

it('puts cancelled trains first, so the 400-train limit never drops one', () => {
  const packet = read([...Array.from({ length: 400 }, (_, i) => train(String(i + 1), [stop(65, i)])), train('900', [stop()], '10', date, true)]);
  expect(packet?.trains).toHaveLength(LIVE_TRAINS_MAX);
  expect(packet?.trains[0]).toEqual({ n: '900', d: date, s: [], x: true });
  expect(packet?.omitted).toBe(1);
  expect(read([{ ...train('92', [], '10', date, true), isDeleted: true }, train('93', [], 'unknown', date, true)])).toMatchObject({ trains: [], omitted: 2 });
});

it.each([
  ['25-hour fall day', '20261101', '2026-11-01T00:00:00-04:00', '2026-11-02T00:00:00-05:00', 90_000],
  ['23-hour spring day', '20260308', '2026-03-08T00:00:00-05:00', '2026-03-09T00:00:00-04:00', 82_800],
  ['repeated fall hour', '20261101', '2026-11-01T01:55:00-04:00', '2026-11-01T01:10:00-05:00', 900],
  ['missing spring hour', '20260308', '2026-03-08T01:55:00-05:00', '2026-03-08T03:10:00-04:00', 900],
  ['yesterday’s train', '20261103', '2026-11-04T00:10:00-05:00', '2026-11-04T00:20:00-05:00', 600],
])('preserves the agency service date and uses elapsed seconds for %s', (_, d, header, departure, delta) => {
  const feedAt = Date.parse(header);
  const bytes = binaryFeed([train('91', [{ stopId: '901', departure: { time: Date.parse(departure) / 1000 } }], '10', d)],
    { timestamp: feedAt / 1000 });
  expect(readTrainUpdates(bytes, feedAt + 8_000)?.trains).toEqual([{ n: '91', d, s: [['901', delta, null]] }]);
});

it('rejects unreadable or differential packets and headers outside the allowed time at receipt', () => {
  expect(readTrainUpdates(Uint8Array.of(255), NOW)).toBeUndefined();
  expect(read([], { incrementality: 1 })).toBeUndefined();
  expect(read([], { timestamp: 0 })).toBeUndefined();
  expect(read([], { timestamp: NOW / 1000 + 61 })).toBeUndefined();
  expect(read([], { timestamp: NOW / 1000 - 301 })).toBeUndefined();
  expect(read([], { timestamp: NOW / 1000 + 60 })?.state).toBe('live');
  expect(read([], { timestamp: NOW / 1000 - 300 })?.state).toBe('live');
});

it('keeps the first 400 trains by end time, counts too-long trains, and allows 40 stops', () => {
  const rows = Array.from({ length: 403 }, (_, i) => train(String(i + 1), [stop(65, i)]));
  rows[0] = train('1', Array.from({ length: 40 }, (_, i) => stop(65, 1 - (39 - i))));
  rows[1] = train('2', Array.from({ length: 41 }, (_, i) => stop(65, 1 - (40 - i))));
  const packet = read(rows.reverse());
  expect(packet?.trains).toHaveLength(LIVE_TRAINS_MAX);
  expect(packet?.trains[0]).toMatchObject({ n: '1' });
  expect(packet?.trains[0]?.s).toHaveLength(40);
  expect(packet?.trains.at(-1)?.n).toBe('401');
  expect(packet?.omitted).toBe(3);
});

it('keeps soonest-ending trains under the JSON byte limit in a 749-train synthetic answer', () => {
  const rows = Array.from({ length: 749 }, (_, i) => train(String(i + 100), Array.from({ length: 18 }, (_, j) => ({
    ...stop(285, i * 57 + j * 120), stopId: String(800 + j), stopTimeProperties: { stopHeadsign: 'Track:12A' },
  }))));
  const packet = read(rows.reverse())!;
  const size = Buffer.byteLength(JSON.stringify(packet));
  expect(size).toBeLessThanOrEqual(LIVE_TRAINS_MAX_BYTES);
  expect(size).toBeGreaterThan(LIVE_TRAINS_MAX_BYTES - 600);
  expect(packet.trains.map(train => Number(train.n))).toEqual(Array.from({ length: packet.trains.length }, (_, i) => i + 100));
  expect(packet.omitted).toBe(749 - packet.trains.length);
  expect(parseLiveTrains(packet)).toEqual(packet);
  expect(parseLiveTrains({ ...packet, trains: rows.slice(0, 400).map(row => ({
    n: row.id, d: date, s: Array.from({ length: 40 }, () => ['900', 12345, 65]),
  })) })).toBeUndefined();
  if (process.env.DALE_TRAIN_FIXTURE_SIZE) console.log(JSON.stringify({ inputBytes: binaryFeed(rows).byteLength, size, kept: packet.trains.length, omitted: packet.omitted }));
});

it('rejects inconsistent, invalid or extra fields in a saved or app packet', () => {
  const packet = read([train('91')])!;
  const first = packet.trains[0]!;
  for (const bad of [
    { ...packet, v: 2 }, { ...packet, source: 'private source' }, { ...packet, crew: 'private' },
    { ...packet, receivedAt: null }, { ...packet, feedAt: NOW / 1000 }, { ...packet, feedAt: NOW + 61_000 },
    { ...packet, omitted: 0 }, { ...packet, omitted: null }, { ...packet, trains: [first, first] },
    ...[{ n: '091' }, { d: '20261131' }, { l: 'NEC' }, { x: true }, { vehicleId: 'private' },
      { s: [], x: false }, { s: [], x: undefined }, { s: [], x: 1 }, { s: [['901', 180, null, true]] }, { s: [['901', null, 65, true]] },
      { s: [['901', null, null, false]] }, { s: [['901', null, null, undefined]] }, { s: [[null, null, null, true]] },
      { s: [['901', 180.5, 65]] }, { s: [['901', 180, 65, '2']] }, { s: [['901', null, null, null, true]] },
      { s: [['901', 180]] }, { s: [[null, 180, 65]] }, { s: [['901', 180, Infinity]] },
      { s: [undefined] }, { s: Array(1) }, { s: Array(41).fill(['901', 180, 65]) },
    ].map(patch => ({ ...packet, trains: [{ ...first, ...patch }] })),
  ]) {
    expect(readSavedTrainUpdates(bad)).toBeUndefined();
    expect(parseLiveTrains(bad)).toBeUndefined();
  }
  expect(parseLiveTrains(unavailableTrains())).toEqual(unavailableTrains());
  expect(parseLiveTrains(unavailableTrains(packet))).toEqual(unavailableTrains(packet));
  expect(parseLiveTrains({ ...packet, state: 'unavailable' })).toBeUndefined();
  expect(readSavedTrainUpdates(unavailableTrains(packet))).toBeUndefined();
});
