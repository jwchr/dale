import { describe, expect, it } from 'vitest';
import { noteWeather, STORM_COUNTY_UGCS, STORM_FORECAST_ZONES, stormWarningsNow, WEATHER_QUARTERS, weatherOf, weatherQuarter, type WeatherDay } from '../../src/domain/stormDays';

// Made-up alerts in the shape of api.weather.gov/alerts/active.
const at = (hhmm: string, date = '2026-12-04', offset = '-05:00') => Date.parse(`${date}T${hhmm}:00${offset}`);
const NOON = at('12:00');
const alert = (more: Record<string, unknown> = {}) => ({ properties: { status: 'Actual', messageType: 'Alert', event: 'Winter Storm Warning',
  effective: '2026-12-04T03:00:00-05:00', onset: null, ends: '2026-12-04T20:00:00-05:00', expires: '2026-12-04T21:00:00-05:00',
  geocode: { UGC: ['NJZ104'] }, parameters: {}, ...more } });
const now = (more: Record<string, unknown> = {}, when = NOON) => stormWarningsNow({ features: [alert(more)] }, when);
const river = { event: 'Flood Warning', parameters: { VTEC: ['/O.CON.KPHI.FL.W.0011.000000T0000Z-000000T0000Z/'] } };

describe('storm warnings in force now', () => {
  it('counts every place of the approved NWS list, and no other', () => {
    expect(STORM_FORECAST_ZONES).toEqual(['NJZ002', 'NJZ004', 'NJZ006', 'NJZ103', 'NJZ104', 'NJZ105', 'NJZ106', 'NYZ072']);
    expect(STORM_COUNTY_UGCS).toEqual(['NJC003', 'NJC013', 'NJC017', 'NJC031', 'NYC061']);
    for (const ugc of [...STORM_FORECAST_ZONES, ...STORM_COUNTY_UGCS]) expect(now({ geocode: { UGC: ['NJZ001', ugc] } }), ugc).toEqual(['Winter Storm Warning']);
    for (const ugc of ['NYZ034', 'NYC031', 'NJZ001', 'NYC081']) expect(now({ geocode: { UGC: [ugc] } }), ugc).toEqual([]);
  });

  it.each(['Winter Storm Warning', 'Blizzard Warning', 'Ice Storm Warning', 'Flood Warning', 'Flash Flood Warning', 'Coastal Flood Warning'])('counts %s', event => {
    expect(now({ event })).toEqual([event]);
  });

  it.each(['Winter Storm Watch', 'Winter Weather Advisory', 'High Wind Warning', 'Flood Advisory', 'Flood Watch', 'constructor'])('ignores %s', event => {
    expect(now({ event })).toEqual([]);
  });

  it('ignores tests, exercises and cancels', () => {
    for (const more of [{ status: 'Test' }, { status: 'Exercise' }, { messageType: 'Cancel' }]) expect(now(more)).toEqual([]);
  });

  it('ignores a river gauge, but not an area flood or a flood warning without a code', () => {
    expect(now(river)).toEqual([]);
    expect(now({ ...river, parameters: { VTEC: ['/O.NEW.KOKX.FA.W.0003.261224T2027Z-261225T1030Z/'] } })).toEqual(['Flood Warning']);
    for (const parameters of [undefined, null, {}, { VTEC: [] }, { VTEC: 'FL.W' }]) expect(now({ ...river, parameters })).toEqual(['Flood Warning']);
    // Two codes, one of them for an area.
    expect(now({ ...river, parameters: { VTEC: [river.parameters.VTEC[0], '/O.NEW.KOKX.FA.W.0003.261224T2027Z-261225T1030Z/'] } })).toEqual(['Flood Warning']);
  });

  it('starts at onset, else effective, and ends at ends, else expires', () => {
    const later = { onset: '2026-12-04T14:00:00-05:00' };
    expect(now(later, at('13:59'))).toEqual([]);
    expect(now(later, at('14:00'))).toEqual(['Winter Storm Warning']);
    expect(now({}, at('20:00'))).toEqual([]);
    expect(now({ ends: null }, at('20:30'))).toEqual(['Winter Storm Warning']);
    expect(now({ ends: null }, at('21:00'))).toEqual([]);
  });

  it('names each kind once and in a fixed order', () => {
    const features = [alert(), alert({ event: 'Flash Flood Warning' }), alert({ geocode: { UGC: ['NYZ072'] } })];
    expect(stormWarningsNow({ features }, NOON)).toEqual(['Flash Flood Warning', 'Winter Storm Warning']);
    expect(stormWarningsNow({ features: [] }, NOON)).toEqual([]);
  });

  it('says unreadable, never "no warning", for a broken list or a warning it cannot place', () => {
    for (const list of [undefined, null, {}, { features: {} }, { features: [null] }, { features: [{}] }, { features: [{ properties: {} }] }]) expect(stormWarningsNow(list, NOON), JSON.stringify(list)).toBeUndefined();
    for (const more of [{ onset: 'soon' }, { effective: '2026-12-04T03:00:00' }, { ends: null, expires: null }, { geocode: null }]) expect(now(more), JSON.stringify(more)).toBeUndefined();
    // The same broken times on an alert that never counts change nothing.
    expect(now({ event: 'Wind Advisory', onset: 'soon' })).toEqual([]);
    expect(now({ geocode: { UGC: ['NJZ001'] }, onset: 'soon' })).toEqual([]);
  });
});

/** A day watched minute by minute, except where `asleep`. */
function watch(date: string, { offset = '-05:00', warn = () => false as boolean, asleep = () => false as boolean, first = false }: { offset?: string; warn?: (t: number) => boolean; asleep?: (t: number) => boolean; first?: boolean } = {}) {
  let day: WeatherDay | undefined, writes = 0;
  for (let t = at('00:00', date, offset); t < at('23:59', date, offset); t += 60_000) {
    const place = weatherQuarter(t);
    if (!place || asleep(t)) continue;
    expect(place.date).toBe(date.replaceAll('-', ''));
    const next = noteWeather(day, place.quarter, warn(t) ? ['Flash Flood Warning'] : [], first && !day);
    if (next !== day) writes++;
    day = next;
  }
  return { day, writes };
}
const between = (from: string, to: string, date = '2026-12-04') => (t: number) => t >= at(from, date) && t < at(to, date);
const AFTER = at('22:00');

describe('the weather of a service date', () => {
  it('is clear for a day watched all along, and only once 10 PM has passed', () => {
    const { day, writes } = watch('2026-12-04');
    expect(writes).toBe(WEATHER_QUARTERS);
    expect(weatherOf('20261204', day, AFTER)).toBe('clear');
    expect(weatherOf('20261204', day, AFTER - 1)).toBe('unknown');
  });

  it('is left out from the moment a warning is seen, and stays so', () => {
    const { day, writes } = watch('2026-12-04', { warn: between('09:07', '09:20') });
    expect(weatherOf('20261204', day, at('10:00'))).toBe('left_out');
    expect(weatherOf('20261204', day, AFTER)).toBe('left_out');
    expect(writes).toBe(WEATHER_QUARTERS + 1);
  });

  it('counts only 5 AM to 10 PM', () => {
    expect(weatherOf('20261204', watch('2026-12-04', { warn: t => t < at('05:00') || t >= AFTER }).day, AFTER)).toBe('clear');
    expect(weatherOf('20261204', watch('2026-12-04', { warn: between('21:59', '22:30') }).day, AFTER)).toBe('left_out');
    expect(weatherOf('20261204', watch('2026-12-04', { warn: between('04:00', '05:01') }).day, AFTER)).toBe('left_out');
  });

  it('is not known when more than an hour is missing, whatever minute it starts, and also at the start and the end', () => {
    const missing = (from: number, minutes: number) => weatherOf('20261204', watch('2026-12-04', { asleep: t => t >= from && t < from + minutes * 60_000 }).day, AFTER);
    const starts = [at('05:00'), AFTER - 61 * 60_000, ...Array.from({ length: 15 }, (_, i) => at('12:00') + i * 60_000)];
    for (const from of starts) expect(missing(from, 61), new Date(from).toISOString()).toBe('unknown');
    for (const from of [...starts.filter((_, i) => i !== 1), AFTER - 30 * 60_000]) expect(missing(from, 30), new Date(from).toISOString()).toBe('clear');
    expect(missing(at('18:00'), 300)).toBe('unknown');
  });

  it('is never clear without a row, with a broken row, or on the day the saving began', () => {
    expect(weatherOf('20261204', undefined, AFTER)).toBe('unknown');
    const { day } = watch('2026-12-04');
    for (const broken of [{ ...day!, quarters: '1' }, { ...day!, quarters: 'x'.repeat(WEATHER_QUARTERS) }, { ...day!, v: 2 }, { ...day!, warnings: undefined }]) expect(weatherOf('20261204', broken as unknown as WeatherDay, AFTER)).toBe('unknown');
    expect(weatherOf('20261204', watch('2026-12-04', { asleep: t => t < at('05:30'), first: true }).day, AFTER)).toBe('unknown');
    expect(weatherOf('20261204', watch('2026-12-04', { first: true, warn: between('09:00', '09:10') }).day, AFTER)).toBe('left_out');
  });

  it('has all its quarter hours on both clock-change days', () => {
    for (const [date, offset] of [['2026-11-01', '-05:00'], ['2027-03-14', '-04:00']] as const) {
      const { day } = watch(date, { offset });
      expect(day!.quarters).toBe('1'.repeat(WEATHER_QUARTERS));
      expect(weatherOf(date.replaceAll('-', ''), day, at('22:00', date, offset))).toBe('clear');
    }
  });
});
