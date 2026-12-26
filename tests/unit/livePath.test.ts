import { expect, it } from 'vitest';
import { LIVE_PATH_MAX_BYTES, LIVE_PATH_SOURCE, parseLivePath, unavailablePath } from '../../src/domain/livePath';
import { readPathArrivals } from '../../worker/live-path';

const NOW = Date.parse('2026-12-26T09:14:31-05:00');
const message = {
  target: 'HOB', headSign: 'Hoboken', secondsToArrival: '123', lastUpdated: '2026-12-26T09:13:15.255835-05:00',
  arrivalTimeMessage: '2 min', lineColor: 'fixture', id: 'private-id',
};
const station = (consideredStation: string, messages: unknown[], label = 'ToNJ') =>
  ({ consideredStation, destinations: [{ label, messages }] });
const reading = (...messages: unknown[]) => readPathArrivals({ results: [station('33S', messages)] }, NOW);
const at = Date.parse('2026-12-26T14:13:15Z') / 1000 + 0.255835;

it('reads only the six stations, retaining exact terminus and route via Hoboken', () => {
  const codes = ['33S', '23S', '14S', '09S', 'CHR', 'HOB'];
  const destinations = [
    ['HOB', 'Hoboken', false], ['JSQ', 'Journal Square', false], ['JSQ', 'Journal Square via Hoboken', true],
    ['33S', '33rd Street', false], ['33S', '33rd Street via Hoboken', true], ['WTC', 'World Trade Center', false],
    ['NWK', 'Newark', false],
  ] as const;
  const parsed = readPathArrivals({ results: [
    ...codes.map((code, i) => station(code, destinations.map(([target, headSign]) => ({ ...message, target, headSign })), i % 2 ? 'ToNY' : 'ToNJ')),
    station('WTC', [message, {}]),
  ] }, NOW);
  expect(parsed?.omitted).toBeUndefined();
  expect(parsed?.trains).toEqual(codes.flatMap((station, i) => destinations.map(([target, , viaHoboken]) => ({
    station, direction: i % 2 ? 'NY' : 'NJ', target, viaHoboken, at, expectedAt: at + 123,
  }))));
});

it('counts an unknown head sign without guessing a route', () => {
  const parsed = reading(message, { ...message, headSign: 'Hoboken via Somewhere' });
  expect(parsed?.trains).toHaveLength(1);
  expect(parsed?.omitted).toBe(1);
});

it('counts unknown targets, mismatched known signs, directions, and malformed messages', () => {
  const parsed = readPathArrivals({ results: [
    station('33S', [{ ...message, target: 'NEW' }, { ...message, target: 'WTC' }, null, message]),
    station('23S', [message], 'south'),
  ] }, NOW);
  expect(parsed?.trains).toHaveLength(1);
  expect(parsed?.omitted).toBe(4);
});

it('rejects invalid times and seconds and keeps the exact age and arrival boundaries', () => {
  const withTime = (delta: number, seconds: string) =>
    ({ ...message, lastUpdated: new Date(NOW + delta).toISOString(), secondsToArrival: seconds });
  const parsed = reading(
    ...[undefined, '', ' 1', '1.2', '-1', '+1', '3e2', '0xA', 123, '123\n'].map(secondsToArrival => ({ ...message, secondsToArrival })),
    ...[undefined, '2026-02-30T09:14:31-05:00', '2026-12-26T09:14:31', '2026-12-26T09:14:31-25:00',
      '2026-12-26T09:14:60-05:00', 'tomorrow'].map(lastUpdated => ({ ...message, lastUpdated })),
    withTime(-300_001, '300'), withTime(60_001, '0'), withTime(0, '7201'),
    withTime(-300_000, '0'), withTime(60_000, '0'), withTime(0, '7200'),
  );
  expect(parsed?.omitted).toBe(19);
  expect(parsed?.trains.map(row => row.expectedAt)).toEqual([NOW / 1000 - 300, NOW / 1000 + 60, NOW / 1000 + 7200]);
});

it.each([
  ['spring forward', '2026-03-08T01:59:30-05:00', '2026-03-08T03:00:30-04:00', '2026-03-08T07:00:31Z', '2026-03-08T07:01:30Z'],
  ['fall back', '2026-11-01T01:59:30-04:00', '2026-11-01T01:00:30-05:00', '2026-11-01T06:00:31Z', '2026-11-01T06:01:30Z'],
])('takes seconds from each row across %s', (_, first, second, receipt, arrival) => {
  const parsed = readPathArrivals({ results: [station('HOB', [
    { ...message, lastUpdated: first, secondsToArrival: '120' },
    { ...message, lastUpdated: second, secondsToArrival: '60' },
  ], 'ToNY')] }, Date.parse(receipt));
  expect(parsed?.trains.map(row => row.at)).toEqual([Date.parse(first) / 1000, Date.parse(second) / 1000]);
  expect(parsed?.trains.map(row => row.expectedAt)).toEqual(Array(2).fill(Date.parse(arrival) / 1000));
});

it('rejects wrong envelopes, ignores irrelevant-only results, and never calls an empty board live', () => {
  for (const input of [null, [], {}, { results: {} }, { results: [] }, { results: [station('WTC', [message])] },
    { results: [null] }, { results: [{ consideredStation: 'HOB' }] },
    { results: [{ consideredStation: 'HOB', destinations: [{ label: 'ToNY', messages: null }] }] }]) {
    expect(readPathArrivals(input, NOW)).toBeUndefined();
  }
  expect(readPathArrivals({ results: [station('HOB', [])] }, NOW)).toBeUndefined();
  expect(readPathArrivals({ results: [station('HOB', [message])] }, -1)).toBeUndefined();
  expect(parseLivePath({ v: 1, source: LIVE_PATH_SOURCE, receivedAt: NOW, state: 'live', trains: [] })).toBeUndefined();
});

it('treats a board whose every row fails as no reading, so the last good one ages out', () => {
  const old = { ...message, lastUpdated: '2026-12-26T09:08:00-05:00' };
  expect(reading(old, old)).toBeUndefined();
  expect(reading({ ...message, headSign: 'New name' })).toBeUndefined();
  expect(reading(old, message)).toMatchObject({ trains: [{ station: '33S' }], omitted: 1 });
});

it('counts rows above the cap and bounds the UTF-8 public answer with fractional times', () => {
  const short = { ...message, lastUpdated: new Date(NOW).toISOString() };
  const rows = reading(...Array(70).fill(short))!;
  expect(rows.trains).toHaveLength(60);
  expect(rows.omitted).toBe(10);
  const long = reading(...Array(70).fill(message))!;
  expect(long.trains).toHaveLength(60);
  expect(long.omitted).toBe(10);
  expect(Buffer.byteLength(JSON.stringify(long))).toBe(7484);
  expect(Buffer.byteLength(JSON.stringify(long))).toBeLessThanOrEqual(LIVE_PATH_MAX_BYTES);
  expect(parseLivePath(long)).toEqual(long);
});

it('strictly validates public replies and refuses extra content at any level', () => {
  const good = reading(message)!;
  expect(parseLivePath(unavailablePath())).toEqual(unavailablePath());
  expect(parseLivePath(unavailablePath(good))).toEqual(unavailablePath(good));
  for (const value of [null, { ...good, v: '1' }, { ...good, source: 'other' }, { ...good, receivedAt: null },
    { ...good, agencyMessage: 'x' }, { ...good, omitted: 0 }, { ...good, omitted: undefined },
    { ...good, state: 'unavailable' }, { ...good, trains: Array(61).fill(good.trains[0]) }]) {
    expect(parseLivePath(value)).toBeUndefined();
  }
  for (const change of [{ lineColor: 'x' }, { station: 'WTC' }, { direction: 'ToNJ' }, { target: 'unknown' },
    { viaHoboken: true }, { at: Infinity }, { at: NOW }, { expectedAt: at - 1 }, { expectedAt: NOW / 1000 + 7201 }]) {
    expect(parseLivePath({ ...good, trains: [{ ...good.trains[0], ...change }] })).toBeUndefined();
  }
});
