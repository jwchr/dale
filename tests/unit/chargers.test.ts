import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { chargerAnswer, chargerQuery, CHARGER_ROWS } from '../../src/domain/chargers';
// @ts-expect-error Native deployment helper intentionally has no bundled declaration.
import { chargersConfigOk, chargersOk } from '../../scripts/worker-deployment-proof.mjs';
import { charger, LIST_AT, question } from '../helpers/chargers';

it('rounds the place to about a block and drops anything else that was sent', () => {
  expect(chargerQuery({ ...question, lat: 40.123456, lon: -74.654321, name: 'John' })).toEqual({ ...question, lat: 40.123, lon: -74.654 });
});

it.each([
  null, 'x', {}, { ...question, lat: '40.9' }, { ...question, lat: NaN }, { ...question, lat: 34, lon: -118 }, { ...question, miles: 0 }, { ...question, miles: 26 },
  { ...question, miles: 2.5 }, { ...question, leaveOutNyc: undefined }, { ...question, order: 'best' },
])('refuses a question that is not one: %j', value => { expect(chargerQuery(value)).toBeUndefined(); });

it('passes on only the named fields of a station', () => {
  const row = { ...charger(1, { times: [['00:00', '08:00', 0.3], ['08:00', '24:00', 0.5]], until: LIST_AT + 1000, price: 0.5 }), vin: 'private', note: 'private' };
  const answer = chargerAnswer({ at: LIST_AT, rows: [row], key: 'private' });
  expect(answer).toEqual({ at: LIST_AT, rows: [charger(1, { times: row.times, until: row.until, price: 0.5 })] });
  expect(JSON.stringify(answer)).not.toContain('private');
});

it('leaves out a station it cannot read and keeps the rest', () => {
  const bad = [null, { ...charger(1), lat: 0 }, { ...charger(1), price: -1 }, { ...charger(1), price: undefined }, { ...charger(1), nacs: 'yes' }, { ...charger(1), nyc: undefined }, { ...charger(1), company: '' }];
  expect(chargerAnswer({ at: LIST_AT, rows: [...bad, charger(2)] })?.rows).toEqual([charger(2)]);
  // Nothing readable at all is a broken answer, not "no chargers near you".
  expect(chargerAnswer({ at: LIST_AT, rows: bad })).toBeUndefined();
  expect(chargerAnswer({ at: LIST_AT, rows: [] })).toEqual({ at: LIST_AT, rows: [] });
});

it.each([null, {}, { at: 'now', rows: [] }, { at: LIST_AT }])('refuses an answer without a list and its age: %j', value => { expect(chargerAnswer(value)).toBeUndefined(); });

it.each([
  ['a gap', [['00:00', '08:00', 0.3], ['09:00', '24:00', 0.5]]], ['an overlap', [['00:00', '08:00', 0.3], ['07:00', '24:00', 0.5]]],
  ['a day that stops early', [['00:00', '08:00', 0.3]]], ['a window that goes nowhere', [['00:00', '00:00', 0.3], ['00:00', '24:00', 0.5]]], ['an odd time', [['00:00', '24:30', 0.3]]],
])('does not guess the price by time of day from %s, and still says it changes', (_, times) => {
  const row = chargerAnswer({ at: LIST_AT, rows: [{ ...charger(1), times, until: LIST_AT + 1000 }] })!.rows[0]!;
  expect(row.times).toEqual([]);
  expect(row.until).toBeUndefined();
  expect(row.top).toBe(true);
});

it('drops times of day that have no end date', () => {
  expect(chargerAnswer({ at: LIST_AT, rows: [{ ...charger(1), times: [['00:00', '24:00', 0.3]] }] })!.rows[0]).toMatchObject({ times: [], top: true });
});

it(`never passes on more than ${CHARGER_ROWS} stations`, () => {
  expect(chargerAnswer({ at: LIST_AT, rows: Array.from({ length: 60 }, (_, n) => charger(n)) })!.rows).toHaveLength(CHARGER_ROWS);
});

it('connects to one named part of Dale Drive and never to all of it', () => {
  const live = { name: 'CHARGERS', type: 'service', service: 'dale-drive', entrypoint: 'NearbyChargers' };
  expect(chargersConfigOk(JSON.parse(readFileSync('worker/wrangler.jsonc', 'utf8')).services)).toBe(true);
  expect(chargersOk([live], true)).toBe(true);
  expect(chargersOk([])).toBe(true);
  expect(chargersOk([], true)).toBe(false);
  for (const wrong of [{ ...live, entrypoint: undefined }, { ...live, entrypoint: 'Car' }, { ...live, service: 'other' }, { ...live, type: 'plain_text' }]) expect(chargersOk([wrong]), JSON.stringify(wrong)).toBe(false);
  expect(chargersOk([live, live])).toBe(false);
  for (const wrong of [undefined, [], [{ binding: 'CHARGERS', service: 'dale-drive' }], [{ binding: 'CHARGERS', service: 'dale-drive', entrypoint: 'NearbyChargers' }, { binding: 'CAR', service: 'dale-drive', entrypoint: 'Car' }]]) expect(chargersConfigOk(wrong)).toBe(false);
});
