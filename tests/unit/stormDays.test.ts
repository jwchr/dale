import { describe, expect, it } from 'vitest';
import {
  PRE_ARCHIVE_CLEAR,
  STORM_COUNTY_UGCS,
  STORM_FORECAST_ZONES,
  weatherVerdict,
  warningActiveToday,
  type NwsAlertProperties,
} from '../../src/domain/stormDays';

const HOUR = 3_600_000;
const DAY = '20261204';
const START = Date.parse('2026-12-04T05:00:00-05:00');
const END = Date.parse('2026-12-04T22:00:00-05:00');
const CLEAR = { state: 'clear' };
const hourlySaves = (start: number) => Array.from({ length: 18 }, (_, hour) => start + hour * HOUR);
const saves = hourlySaves(START);

function warning(overrides: Partial<NwsAlertProperties> = {}): NwsAlertProperties {
  return {
    id: 'original', status: 'Actual', messageType: 'Alert', event: 'Winter Storm Warning',
    sent: '2026-12-04T03:00:00-05:00', effective: '2026-12-04T03:00:00-05:00',
    onset: null, ends: '2026-12-04T20:00:00-05:00', expires: '2026-12-04T21:00:00-05:00',
    geocode: { UGC: ['NJZ104'] }, references: [],
    ...overrides,
  };
}

function successor(
  original: NwsAlertProperties,
  id: string,
  effective: string,
  overrides: Partial<NwsAlertProperties>,
): NwsAlertProperties {
  return warning({
    ...original, id, sent: effective, effective,
    messageType: 'Update', references: [{ identifier: original.id, sent: original.sent }],
    ...overrides,
  });
}

const leftOut = (event: string, ...ids: string[]) => ({ state: 'left_out', warnings: [{ event, ids }] });

describe('storm-day weather verdicts', () => {
  it('uses the exact forecast and county codes from the approved NWS list', () => {
    expect(STORM_FORECAST_ZONES).toEqual(['NJZ002', 'NJZ004', 'NJZ006', 'NJZ103', 'NJZ104', 'NJZ105', 'NJZ106', 'NYZ072']);
    expect(STORM_COUNTY_UGCS).toEqual(['NJC003', 'NJC013', 'NJC017', 'NJC031', 'NYC061']);
    for (const ugc of [...STORM_FORECAST_ZONES, ...STORM_COUNTY_UGCS]) {
      const alert = warning({ geocode: { UGC: [ugc] } });
      expect(weatherVerdict(DAY, [alert], saves), ugc).toEqual(leftOut(alert.event, alert.id));
    }
  });

  it.each([
    'Winter Storm Warning', 'Blizzard Warning', 'Ice Storm Warning',
    'Flood Warning', 'Flash Flood Warning', 'Coastal Flood Warning',
  ])('counts an Actual %s', (event) => {
    const alert = warning({ event });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(event, alert.id));
  });

  it.each(['Winter Storm Watch', 'Winter Weather Advisory', 'High Wind Warning', 'Flood Advisory', 'Flood Warning Extra'])(
    'ignores %s', (event) => expect(weatherVerdict(DAY, [warning({ event })], saves)).toEqual(CLEAR),
  );

  it.each(['NYZ034', 'NYZ035', 'NYC031'])('ignores the New York Essex code %s', (ugc) => {
    expect(weatherVerdict(DAY, [warning({ geocode: { UGC: [ugc] } })], saves)).toEqual(CLEAR);
  });

  it('leaves out November 26 but counts November 27 for the approved Coastal Flood Warning fixture', () => {
    // Reconstructed from the plan's actual event, places and interval. The fixture ID is synthetic.
    const alert = warning({
      id: 'nov-26-coastal-flood', event: 'Coastal Flood Warning',
      sent: '2026-11-26T07:00:00-05:00', effective: '2026-11-26T07:00:00-05:00',
      ends: '2026-11-27T04:16:00-05:00', expires: '2026-11-27T04:16:00-05:00',
      geocode: { UGC: ['NJZ104', 'NJZ006', 'NJZ106', 'NYZ072'] },
    });
    expect(weatherVerdict('20261126', [alert], hourlySaves(Date.parse('2026-11-26T10:00:00Z'))))
      .toEqual(leftOut(alert.event, alert.id));
    expect(weatherVerdict('20261127', [alert], hourlySaves(Date.parse('2026-11-27T10:00:00Z')))).toEqual(CLEAR);
  });

  it('waits for Friday onset on a warning issued Thursday', () => {
    const alert = warning({
      sent: '2026-12-03T10:00:00-05:00', effective: '2026-12-03T11:00:00-05:00',
      onset: '2026-12-04T06:00:00-05:00',
    });
    expect(weatherVerdict('20261203', [alert], hourlySaves(START - 24 * HOUR))).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [alert], [])).toEqual(leftOut(alert.event, alert.id));
  });

  it('starts at effective when onset is earlier', () => {
    const alert = warning({
      onset: '2026-12-04T21:00:00-05:00', effective: '2026-12-04T23:00:00-05:00',
      ends: '2026-12-05T06:00:00-05:00',
    });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(CLEAR);
  });

  it.each(['22:00:00', '23:00:00'])('ignores a warning starting at %s Eastern', (time) => {
    const alert = warning({ effective: `2026-12-04T${time}-05:00`, ends: '2026-12-05T06:00:00-05:00' });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(CLEAR);
  });

  it.each(['04:59:00', '05:00:00'])('ignores a warning ending at %s Eastern', (time) => {
    expect(weatherVerdict(DAY, [warning({ ends: `2026-12-04T${time}-05:00` })], saves)).toEqual(CLEAR);
  });

  it('uses expires as the end when ends is null and prefers a readable ends', () => {
    const expires = '2026-12-04T05:01:00-05:00';
    const alert = warning({ ends: null, expires });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
    expect(weatherVerdict(DAY, [{ ...alert, ends: '2026-12-04T04:59:00-05:00' }], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...alert, expires: '2026-12-04T04:59:00-05:00' }], saves)).toEqual(CLEAR);
  });

  it('falls back to effective for an unreadable onset', () => {
    const alert = warning({ onset: 'garbage', effective: '2026-12-04T06:00:00-05:00' });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
    expect(warningActiveToday(DAY, [alert], START, START)).toBe(false);
    expect(warningActiveToday(DAY, [alert], START + HOUR, START + HOUR)).toBe(true);
    // A save time later than now is not a fresh save.
    expect(warningActiveToday(DAY, [alert], START + HOUR, START + HOUR + 1)).toBe(false);
    // A now that is not a number is never fresh.
    expect(warningActiveToday(DAY, [alert], Number.NaN, START + HOUR)).toBe(false);
  });

  it('falls back to expires for an unreadable ends', () => {
    const alert = warning({ ends: 'garbage', expires: '2026-12-04T05:01:00-05:00' });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
    expect(weatherVerdict(DAY, [{ ...alert, expires: '2026-12-04T04:59:00-05:00' }], saves)).toEqual(CLEAR);
  });

  it.each([null, 'garbage'])('holds for unreadable expires with ends %s', (ends) => {
    const alert = warning({ ends, expires: 'garbage' });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual({
      state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert',
    });
    expect(weatherVerdict(DAY, [alert], saves, { decision: 'counted' })).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [alert], saves, { decision: 'left_out' })).toEqual({ state: 'left_out', warnings: [] });
    expect(warningActiveToday(DAY, [alert], START, START)).toBe(false);
  });

  it('truncates unreadable intervals but gives a readable overlapping warning priority', () => {
    const alert = warning({ ends: null, expires: 'garbage', onset: '2026-12-04T06:00:00-05:00' });
    const early = successor(alert, 'cancel', '2026-12-04T05:59:00-05:00', { messageType: 'Cancel' });
    const late = successor(alert, 'cancel', '2026-12-04T06:01:00-05:00', { messageType: 'Cancel' });
    const readable = warning({ id: 'readable' });
    expect(weatherVerdict(DAY, [alert, early], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [alert, late], saves)).toEqual({
      state: 'held', gapStart: START + HOUR, gapEnd: END, reason: 'unreadable_alert',
    });
    expect(weatherVerdict(DAY, [alert, readable], [], { decision: 'counted' }))
      .toEqual(leftOut(readable.event, readable.id));
  });

  it('uses the sent time when effective is unreadable, and holds when a message has neither', () => {
    const alert = warning({ effective: 'garbage' });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
    const cancel = successor(warning(), 'cancel', '2026-12-04T04:00:00-05:00', {
      messageType: 'Cancel', effective: 'garbage',
    });
    expect(weatherVerdict(DAY, [cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [warning(), cancel], saves)).toEqual(CLEAR);
    // A Cancel with neither cannot be placed in time, so the warning may have ended before 5 AM: held.
    const unplaced = { ...cancel, sent: 'garbage' };
    expect(weatherVerdict(DAY, [warning(), unplaced], saves)).toEqual({
      state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert',
    });
  });

  it('holds the day for a warning whose sent and effective times are both unreadable', () => {
    const untimed = warning({ id: 'untimed', sent: 'garbage', effective: 'garbage' });
    expect(weatherVerdict(DAY, [untimed], saves)).toEqual({
      state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert',
    });
    const readable = warning({ id: 'readable', geocode: { UGC: ['NJZ006'] } });
    expect(weatherVerdict(DAY, [untimed, readable], saves)).toEqual(leftOut(readable.event, readable.id));
    expect(weatherVerdict(DAY, [untimed], saves, { decision: 'counted' })).toEqual(CLEAR);
    // A readable end before the window starts rules the day out; an end after it still holds.
    expect(weatherVerdict(DAY, [{ ...untimed, ends: '2026-12-04T05:00:00-05:00' }], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...untimed, ends: null, expires: '2026-12-03T20:00:00-05:00' }], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...untimed, ends: '2026-12-04T05:00:01-05:00' }], saves).state).toBe('held');
    // A readable onset at or after 10 PM rules the day out; one just before 10 PM still holds it.
    const lateOnset = { ...untimed, onset: '2026-12-04T22:00:00-05:00', ends: '2026-12-05T06:00:00-05:00' };
    expect(weatherVerdict(DAY, [lateOnset], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...lateOnset, onset: '2026-12-04T21:59:59-05:00' }], saves).state).toBe('held');
    expect(weatherVerdict(DAY, [{ ...lateOnset, onset: 'garbage' }], saves).state).toBe('held');
    // A readable onset at or after its readable end never ran, so it holds nothing; 7 AM to 8 AM still holds.
    const backwards = { ...untimed, onset: '2026-12-04T08:00:00-05:00', ends: '2026-12-04T07:00:00-05:00' };
    expect(weatherVerdict(DAY, [backwards], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...backwards, ends: '2026-12-04T08:00:00-05:00' }], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [{ ...backwards, onset: '2026-12-04T07:00:00-05:00', ends: '2026-12-04T08:00:00-05:00' }], saves).state).toBe('held');
    // Only an Actual qualifying warning for our places holds the day.
    const others: NwsAlertProperties[] = [
      { ...untimed, event: 'Winter Weather Advisory' },
      { ...untimed, geocode: { UGC: ['NJZ999'] } },
      { ...untimed, status: 'Test' },
      { ...untimed, messageType: 'Cancel' },
    ];
    for (const other of others) expect(weatherVerdict(DAY, [other], saves)).toEqual(CLEAR);
  });

  it('a warning replaced or cancelled by a message with no readable time is held, not left out (CodeRabbit CLI at 9d34609)', () => {
    const original = warning();
    const update = warning({
      id: 'update', messageType: 'Update', sent: 'garbage', effective: 'garbage', ends: '2026-12-04T04:59:00-05:00',
      references: [{ identifier: original.id, sent: original.sent }],
    });
    const cancel = warning({
      id: 'cancel', messageType: 'Cancel', sent: '2026-12-04T04:59:00-05:00', effective: '2026-12-04T04:59:00-05:00',
      references: [{ identifier: update.id, sent: update.sent }],
    });
    const held = { state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert' };
    expect(weatherVerdict(DAY, [original], saves).state).toBe('left_out');
    for (const alerts of [[original, update, cancel], [cancel, update, original], [original, update]]) {
      expect(weatherVerdict(DAY, alerts, saves)).toEqual(held);
    }
    // An untimed Cancel naming the warning leaves its end just as unknown.
    expect(weatherVerdict(DAY, [original, { ...cancel, sent: 'garbage', effective: 'garbage',
      references: [{ identifier: original.id, sent: original.sent }] }], saves)).toEqual(held);
    // A warning that began inside the window surely touched it, so the day is still left out.
    const later = warning({ sent: '2026-12-04T06:00:00-05:00', effective: '2026-12-04T06:00:00-05:00' });
    expect(weatherVerdict(DAY, [later, update], saves).state).toBe('left_out');
  });

  it('a later Update ends only the parallel warning it replaces (CodeRabbit CLI at df4232b)', () => {
    const original = warning();
    const short = successor(original, 'short', '2026-12-04T04:00:00-05:00', { ends: '2026-12-04T04:30:00-05:00' });
    const long = successor(original, 'long', '2026-12-04T04:00:00-05:00', {});
    const downgrade = successor(short, 'downgrade', '2026-12-04T04:15:00-05:00', { event: 'Winter Weather Advisory' });
    for (const alerts of [[original, short, long, downgrade], [downgrade, long, short, original]]) {
      expect(weatherVerdict(DAY, alerts, saves)).toEqual(leftOut(long.event, long.id));
    }
    // An Update that names the shared original takes the place over from both branches.
    const takeover = successor(original, 'takeover', '2026-12-04T04:15:00-05:00', { event: 'Winter Weather Advisory' });
    for (const alerts of [[original, short, long, takeover], [takeover, long, short, original]]) {
      expect(weatherVerdict(DAY, alerts, saves)).toEqual(CLEAR);
    }
  });

  it('a message with no readable time holds every warning it may have ended, by lineage and place (Neon ze and zf, CodeRabbit CLI at df4232b)', () => {
    const held = { state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert' };
    const original = warning();
    const untimedCancel = (names: NwsAlertProperties, UGC: string[]) => warning({
      id: 'cancel', messageType: 'Cancel', sent: 'garbage', effective: 'garbage', geocode: { UGC },
      references: [{ identifier: names.id, sent: names.sent }],
    });
    // A Cancel naming the original may have ended the Update that replaced it, too.
    const update = successor(original, 'update', '2026-12-04T04:00:00-05:00', {});
    for (const UGC of [[], ['NJZ104']]) {
      expect(weatherVerdict(DAY, [original, update, untimedCancel(original, UGC)], saves)).toEqual(held);
      expect(weatherVerdict(DAY, [untimedCancel(original, UGC), update, original], saves)).toEqual(held);
    }
    // A Cancel that lists only other places, ours or not, leaves this one's warning alone.
    for (const UGC of [['NJZ006'], ['NJZ999']]) {
      expect(weatherVerdict(DAY, [original, untimedCancel(original, UGC)], saves)).toEqual(leftOut(original.event, original.id));
      expect(weatherVerdict(DAY, [original, update, untimedCancel(original, UGC)], saves)).toEqual(leftOut(update.event, update.id));
    }
    // A warning issued at 3 AM for a 6 AM start may have been cancelled before it began.
    const future = warning({ onset: '2026-12-04T06:00:00-05:00' });
    expect(weatherVerdict(DAY, [future], saves)).toEqual(leftOut(future.event, future.id));
    expect(weatherVerdict(DAY, [future, untimedCancel(future, [])], saves))
      .toEqual({ ...held, gapStart: START + HOUR });
    // The live line does not show a warning whose end is unknown, unless it took effect inside the window.
    const noon = START + 7 * HOUR;
    expect(warningActiveToday(DAY, [original], noon, noon)).toBe(true);
    expect(warningActiveToday(DAY, [original, untimedCancel(original, [])], noon, noon)).toBe(false);
    expect(warningActiveToday(DAY, [original, update, untimedCancel(original, ['NJZ104'])], noon, noon)).toBe(false);
    // An untimed Update that a later readable Update names cannot have ended that later one (Neon zf).
    const u1 = { ...successor(original, 'u1', '2026-12-04T03:00:00-05:00', {}), sent: 'garbage', effective: 'garbage' };
    const u2 = { ...successor(original, 'u2', '2026-12-04T04:00:00-05:00', {}),
      references: [{ identifier: original.id, sent: original.sent }, { identifier: 'u1', sent: 'garbage' }] };
    expect(weatherVerdict(DAY, [original, u1, u2], saves)).toEqual(leftOut(u2.event, u2.id));
    expect(weatherVerdict(DAY, [u2, u1, original], saves)).toEqual(leftOut(u2.event, u2.id));
    expect(warningActiveToday(DAY, [original, u1, u2], noon, noon)).toBe(true);
    expect(warningActiveToday(DAY, [original, untimedCancel(original, ['NJZ006'])], noon, noon)).toBe(true);
    const sixAm = warning({ sent: '2026-12-04T06:00:00-05:00', effective: '2026-12-04T06:00:00-05:00' });
    expect(warningActiveToday(DAY, [sixAm, untimedCancel(sixAm, [])], noon, noon)).toBe(true);
  });

  it('an untimed Update naming one branch, with the original only as history, leaves the other branch alone (CodeRabbit CLI at efd0104)', () => {
    const m1 = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    const named = (alert: NwsAlertProperties) => ({ identifier: alert.id, sent: alert.sent });
    const split = '2026-12-04T03:30:00-05:00';
    const b2 = successor(m1, 'b2', split, { geocode: { UGC: ['NJZ104'] } });
    const h2 = successor(m1, 'h2', split, { geocode: { UGC: ['NJZ006'] } });
    const advisory = (references: NwsAlertProperties[]) => warning({
      id: 'advisory', messageType: 'Update', event: 'Winter Weather Advisory', sent: 'garbage', effective: 'garbage',
      references: references.map(named),
    });
    const noon = START + 7 * HOUR;
    const history = advisory([m1, b2]);
    expect(warningActiveToday(DAY, [m1, b2, h2, history], noon, noon)).toBe(true);
    expect(warningActiveToday(DAY, [history, h2, b2, m1], noon, noon)).toBe(true);
    expect(weatherVerdict(DAY, [m1, b2, h2, history], saves)).toEqual(leftOut(m1.event, h2.id));
    // Naming only the original may have ended both branches.
    const held = { state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert' };
    expect(weatherVerdict(DAY, [m1, b2, h2, advisory([m1])], saves)).toEqual(held);
    expect(warningActiveToday(DAY, [m1, b2, h2, advisory([m1])], noon, noon)).toBe(false);
  });

  it('a readable Cancel naming an untimed warning ends it (CodeRabbit CLI at 5a37256)', () => {
    const untimed = warning({ id: 'untimed', sent: 'garbage', effective: 'garbage', onset: '2026-12-04T06:00:00-05:00' });
    const cancel = warning({
      id: 'cancel', messageType: 'Cancel', sent: '2026-12-04T04:59:00-05:00', effective: '2026-12-04T04:59:00-05:00',
      references: [{ identifier: untimed.id, sent: untimed.sent }],
    });
    expect(weatherVerdict(DAY, [untimed, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, untimed], saves)).toEqual(CLEAR);
    // A Cancel that lists no places at all also ends it.
    expect(weatherVerdict(DAY, [untimed, { ...cancel, geocode: { UGC: [] } }], saves)).toEqual(CLEAR);
    // A Cancel for only some of its places or only outside places (Neon zb), one naming another message,
    // an unreadable one or a later one still holds.
    const held = [
      { ...cancel, geocode: { UGC: ['NJZ006'] } },
      { ...cancel, geocode: { UGC: ['NJZ999'] } },
      { ...cancel, geocode: { UGC: ['NJZ001'] } },
      { ...cancel, references: [{ identifier: 'other', sent: untimed.sent }] },
      { ...cancel, sent: 'garbage', effective: 'garbage' },
      { ...cancel, sent: '2026-12-04T07:00:00-05:00', effective: '2026-12-04T07:00:00-05:00' },
    ];
    for (const other of held) expect(weatherVerdict(DAY, [untimed, other], saves).state).toBe('held');
  });

  it('readable Cancels that together cover every place of an untimed warning end it at the latest one (CodeRabbit CLI at a3e2b51)', () => {
    const at = (time: string) => `2026-12-04T${time}:00-05:00`;
    const untimed = warning({
      id: 'untimed', sent: 'garbage', effective: 'garbage', onset: at('06:00'), geocode: { UGC: ['NJZ104', 'NJZ006'] },
    });
    const cancelFor = (id: string, time: string, UGC: string[]) => warning({
      id, messageType: 'Cancel', sent: at(time), effective: at(time), geocode: { UGC },
      references: [{ identifier: untimed.id, sent: untimed.sent }],
    });
    const first = cancelFor('cancel-first', '04:30', ['NJZ104']);
    const second = cancelFor('cancel-second', '04:59', ['NJZ006']);
    // Both places ended by 4:59, before the 6 AM onset.
    expect(weatherVerdict(DAY, [untimed, first, second], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [second, untimed, first], saves)).toEqual(CLEAR);
    // A no-place Cancel covers the place the first Cancel left.
    expect(weatherVerdict(DAY, [untimed, first, { ...second, geocode: { UGC: [] } }], saves)).toEqual(CLEAR);
    // One place still open, or ended only after onset, may have run into the window.
    expect(weatherVerdict(DAY, [untimed, first], saves).state).toBe('held');
    expect(weatherVerdict(DAY, [untimed, first, cancelFor('cancel-late', '07:00', ['NJZ006'])], saves).state).toBe('held');
  });

  it('treats a time with no zone as unreadable, whatever zone the computer is in (CodeRabbit CLI at 5a37256)', () => {
    // A 4:30 AM warning whose end has no zone falls back to its 6 AM expiry, so the day is left out.
    const alert = warning({
      sent: '2026-12-04T04:30:00-05:00', effective: '2026-12-04T04:30:00-05:00',
      ends: '2026-12-04T05:30:00', expires: '2026-12-04T06:00:00-05:00',
    });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
    // A zoneless end before the window: with expiry before 5 AM too, the day is clear.
    expect(weatherVerdict(DAY, [{ ...alert, expires: '2026-12-04T04:45:00-05:00' }], saves)).toEqual(CLEAR);
    // A time ending in Z is read as UTC: 10:30Z is 5:30 AM Eastern, inside the window.
    expect(weatherVerdict(DAY, [{ ...alert, ends: '2026-12-04T10:30:00Z' }], saves)).toEqual(leftOut(alert.event, alert.id));
    expect(weatherVerdict(DAY, [{ ...alert, ends: '2026-12-04T09:59:00Z' }], saves)).toEqual(CLEAR);
  });

  it.each(['Test', 'Exercise'])('ignores %s alerts and their cancellations', (status) => {
    const actual = warning();
    const other = { ...actual, status };
    const cancel = successor(actual, 'cancel', '2026-12-04T04:00:00-05:00', { messageType: 'Cancel', status });
    expect(weatherVerdict(DAY, [other], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [actual, cancel], saves)).toEqual(leftOut(actual.event, actual.id));
  });

  it('a Cancel naming an advisory that already ended a warning ends that warning from the Cancel time (CodeRabbit CLI at efd0104)', () => {
    const at = (time: string) => `2026-12-04T${time}:00-05:00`;
    const sixAm = warning({ onset: at('06:00'), ends: at('23:00') });
    const advisory = successor(sixAm, 'advisory', at('04:00'), { effective: at('07:00'), onset: null, event: 'Winter Weather Advisory' });
    const cancel = successor(advisory, 'cancel', at('04:30'), { messageType: 'Cancel' });
    // Without the Cancel, the warning runs 6 to 7 AM.
    expect(weatherVerdict(DAY, [sixAm, advisory], saves)).toEqual(leftOut(sixAm.event, sixAm.id));
    expect(weatherVerdict(DAY, [sixAm, advisory, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, advisory, sixAm], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [sixAm, advisory, { ...cancel, geocode: { UGC: [] } }], saves)).toEqual(CLEAR);
    // A Cancel for another place, or for a message on another branch, leaves it.
    expect(weatherVerdict(DAY, [sixAm, advisory, { ...cancel, geocode: { UGC: ['NJZ006'] } }], saves)).toEqual(leftOut(sixAm.event, sixAm.id));
    const other = warning({ id: 'other', geocode: { UGC: ['NJZ006'] } });
    const cancelOther = successor(other, 'cancel-other', at('04:30'), { messageType: 'Cancel', geocode: { UGC: [] } });
    expect(weatherVerdict(DAY, [sixAm, advisory, other, cancelOther], saves)).toEqual(leftOut(sixAm.event, sixAm.id));
  });

  it('links messages through an advisory whose times are unreadable (CodeRabbit CLI at a3e2b51)', () => {
    const at = (time: string) => `2026-12-04T${time}:00-05:00`;
    const original = warning({ ends: at('23:00') });
    const advisory = successor(original, 'advisory', at('03:30'), {
      sent: 'garbage', effective: 'garbage', event: 'Winter Weather Advisory',
    });
    const update = successor(advisory, 'update', at('04:00'), { event: 'Winter Storm Warning', onset: at('06:00') });
    const cancel = successor(original, 'cancel', at('04:59'), { messageType: 'Cancel' });
    // The 4 AM Update replaces the original through the advisory and runs from 6 AM.
    expect(weatherVerdict(DAY, [original, advisory, update], saves)).toEqual(leftOut(update.event, update.id));
    // A 4:59 Cancel of the original also ends the Update that descends from it, before its onset.
    expect(weatherVerdict(DAY, [original, advisory, update, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, update, advisory, original], saves)).toEqual(CLEAR);
  });

  it('a Cancel before onset also ends the warning an Update replaced at a later effective time (CodeRabbit CLI at 1d2ea75)', () => {
    const alert = warning({ onset: '2026-12-04T06:00:00-05:00' });
    const update = successor(alert, 'update', '2026-12-04T04:00:00-05:00', { effective: '2026-12-04T07:00:00-05:00', onset: null });
    const cancel = successor(update, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [alert, update, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, update, alert], saves)).toEqual(CLEAR);
    const sixThirty = START + 1.5 * HOUR;
    expect(warningActiveToday(DAY, [alert, update, cancel], sixThirty, sixThirty)).toBe(false);
    // A Cancel for one of two parallel Updates leaves the Alert running until the other takes over (Neon zg).
    const branchA = successor(alert, 'branch-a', '2026-12-04T04:00:00-05:00', { effective: '2026-12-04T07:00:00-05:00', onset: null });
    const branchB = successor(alert, 'branch-b', '2026-12-04T04:00:00-05:00', { effective: '2026-12-04T07:00:00-05:00', onset: null });
    const cancelA = successor(branchA, 'cancel-a', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [alert, branchA, branchB, cancelA], saves)).toEqual(leftOut(alert.event, alert.id, branchB.id));
    expect(weatherVerdict(DAY, [cancelA, branchB, branchA, alert], saves)).toEqual(leftOut(alert.event, alert.id, branchB.id));
    expect(warningActiveToday(DAY, [alert, branchA, branchB, cancelA], sixThirty, sixThirty)).toBe(true);
    // Without the Cancel, the Alert still runs from 6 AM until the Update takes over at 7 AM.
    expect(weatherVerdict(DAY, [alert, update], saves)).toEqual(leftOut(alert.event, alert.id, update.id));
    expect(warningActiveToday(DAY, [alert, update], sixThirty, sixThirty)).toBe(true);
  });

  it('ends a warning at the cancellation effective time, including cancellation before onset', () => {
    const original = warning({ onset: '2026-12-04T06:00:00-05:00' });
    const early = successor(original, 'cancel', '2026-12-04T05:59:00-05:00', {
      messageType: 'Cancel', geocode: { UGC: [] },
    });
    const late = { ...early, sent: '2026-12-04T05:59:00-05:00', effective: '2026-12-04T06:01:00-05:00' };
    expect(weatherVerdict(DAY, [early, original], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [late, original], saves)).toEqual(leftOut(original.event, original.id));
  });

  // In the second case the Cancel takes effect a minute earlier, so it is applied first (CodeRabbit CLI at 1d2ea75).
  it.each([
    ['update is applied first', 'a-update', 'z-cancel', '2026-12-04T04:00:00-05:00'],
    ['cancel is applied first', 'z-update', 'a-cancel', '2026-12-04T03:59:00-05:00'],
  ])('keeps Bergen after a split issuance where the %s', (_order, updateId, cancelId, cancelEffective) => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    const time = '2026-12-04T04:00:00-05:00';
    const update = successor(original, updateId, time, { geocode: { UGC: ['NJZ104'] } });
    const cancel = successor(original, cancelId, time, {
      messageType: 'Cancel', effective: cancelEffective, geocode: { UGC: ['NJZ006'] },
    });
    expect(weatherVerdict(DAY, [cancel, original, update], saves)).toEqual(leftOut(update.event, update.id));
  });

  it('keeps Hudson and drops Bergen when the only update lists Hudson', () => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    const update = successor(original, 'hudson', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ006'] } });
    expect(weatherVerdict(DAY, [original, update], saves)).toEqual(leftOut(update.event, update.id));
  });

  it.each([
    ['a lists Bergen, z replaces it', 'a', 'z'],
    ['z lists Bergen, a replaces it', 'z', 'a'],
  ])('ends Bergen when one same-time Update lists it and another replaces that Update (%s)', (_, listerId, replacerId) => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    const time = '2026-12-04T04:00:00-05:00';
    const lister = successor(original, listerId, time, { geocode: { UGC: ['NJZ104'] } });
    const replacer = successor(original, replacerId, time, {
      geocode: { UGC: ['NJZ006'] },
      references: [{ identifier: original.id, sent: original.sent }, { identifier: listerId, sent: time }],
    });
    expect(weatherVerdict(DAY, [original, lister, replacer], saves)).toEqual(leftOut(original.event, replacerId));
  });

  it.each([
    ['warning first', 'a-warning', 'z-advisory'],
    ['advisory first', 'z-warning', 'a-advisory'],
  ])('applies a same-time Update after the Update it replaces (%s by id)', (_, warningId, advisoryId) => {
    const original = warning({ effective: '2026-12-04T02:00:00-05:00', sent: '2026-12-04T02:00:00-05:00' });
    const time = '2026-12-04T04:00:00-05:00';
    const reaffirm = successor(original, warningId, time, {});
    const downgrade = successor(original, advisoryId, time, {
      event: 'Winter Weather Advisory',
      references: [{ identifier: original.id, sent: original.sent }, { identifier: warningId, sent: time }],
    });
    expect(weatherVerdict(DAY, [original, reaffirm, downgrade], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [downgrade, reaffirm, original], saves)).toEqual(CLEAR);
  });

  it.each([
    ['reaffirm first', 'a-reaffirm', 'z-shorten'],
    ['shorten first', 'z-reaffirm', 'a-shorten'],
  ])('applies a same-time shorter end after the Update it replaces (%s by id)', (_, reaffirmId, shortenId) => {
    const original = warning({ effective: '2026-12-04T02:00:00-05:00', sent: '2026-12-04T02:00:00-05:00' });
    const time = '2026-12-04T04:00:00-05:00';
    const reaffirm = successor(original, reaffirmId, time, {});
    const shorten = successor(original, shortenId, time, {
      ends: '2026-12-04T04:30:00-05:00', expires: '2026-12-04T04:30:00-05:00',
      references: [{ identifier: original.id, sent: original.sent }, { identifier: reaffirmId, sent: time }],
    });
    expect(weatherVerdict(DAY, [original, reaffirm, shorten], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [shorten, reaffirm, original], saves)).toEqual(CLEAR);
  });

  it('still applies both messages when same-issuance references loop', () => {
    const sent = '2026-12-04T04:00:00-05:00';
    // No other warning: the verdict depends only on the two looped messages.
    const w = warning({ id: 'w', messageType: 'Update', sent, effective: '2026-12-04T05:30:00-05:00',
      references: [{ identifier: 'x', sent }] });
    const x = warning({ id: 'x', messageType: 'Update', sent, effective: '2026-12-04T06:00:00-05:00',
      references: [{ identifier: 'w', sent }] });
    // In a loop neither message replaces the other, so w runs 5:30 to 6:00 and x from 6:00.
    expect(weatherVerdict(DAY, [x, w], saves)).toEqual(leftOut(w.event, w.id, x.id));
    expect(weatherVerdict(DAY, [w, x], saves)).toEqual(leftOut(w.event, w.id, x.id));
  });

  it('a same-issuance reference loop does not end the places both messages list', () => {
    // Both 4 AM Updates replace the original and name each other; Bergen stays under warning from x.
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    const time = '2026-12-04T04:00:00-05:00';
    const refs = (other: string) => [{ identifier: original.id, sent: original.sent }, { identifier: other, sent: time }];
    const x = successor(original, 'x', time, { references: refs('w') });
    const w = successor(original, 'w', time, { references: refs('x') });
    // Neither loop member replaces the other, so both stay in effect for Bergen.
    expect(weatherVerdict(DAY, [original, x, w], saves)).toEqual(leftOut(original.event, 'w', 'x'));
    expect(weatherVerdict(DAY, [w, x, original], saves)).toEqual(leftOut(original.event, 'w', 'x'));
  });

  describe('two Updates sent together that do not replace each other stay closable (Neon z)', () => {
    const at = (time: string) => `2026-12-04T${time}:00-05:00`;
    const original = warning({ ends: at('23:00'), expires: at('23:30') });
    const ref = (alert: NwsAlertProperties) => ({ identifier: alert.id, sent: alert.sent });
    // One message runs to 8 PM and one ends at 4:30 AM; the ids swap so id order never decides.
    const pairs = [['a', 'b'], ['b', 'a']] as const;
    const parallel = (long: string, short: string) => ({
      long: successor(original, long, at('04:00'), { ends: at('20:00') }),
      short: successor(original, short, at('04:00'), { ends: at('04:30') }),
    });
    const both = (alerts: NwsAlertProperties[]) => [alerts, [...alerts].reverse()];

    it('without a later message the longer one counts', () => {
      for (const [long, short] of pairs) {
        const pair = parallel(long, short);
        for (const alerts of both([original, pair.long, pair.short])) {
          expect(weatherVerdict(DAY, alerts, saves)).toEqual(leftOut(original.event, long));
        }
      }
    });

    it('a Cancel naming the original, sent with them, ends both', () => {
      for (const [long, short] of pairs) {
        const pair = parallel(long, short);
        const cancel = successor(original, 'cancel', at('04:15'), { sent: at('04:00'), messageType: 'Cancel' });
        for (const alerts of both([original, pair.long, pair.short, cancel])) {
          expect(weatherVerdict(DAY, alerts, saves)).toEqual(CLEAR);
        }
      }
    });

    it('a later Cancel naming both ends both', () => {
      for (const [long, short] of pairs) {
        const pair = parallel(long, short);
        const cancel = successor(original, 'cancel', at('04:30'), {
          messageType: 'Cancel', references: [ref(pair.long), ref(pair.short)] });
        for (const alerts of both([original, pair.long, pair.short, cancel])) {
          expect(weatherVerdict(DAY, alerts, saves)).toEqual(CLEAR);
        }
      }
    });

    it('a later Update naming all three that downgrades, shortens or drops Bergen ends both', () => {
      const changes: Partial<NwsAlertProperties>[] = [
        { event: 'Winter Weather Advisory' },
        { ends: at('04:45') },
        { geocode: { UGC: ['NJZ108'] } },
      ];
      for (const [long, short] of pairs) {
        const pair = parallel(long, short);
        for (const change of changes) {
          const update = successor(original, 'update', at('04:30'), {
            references: [ref(original), ref(pair.long), ref(pair.short)], ...change });
          for (const alerts of both([original, pair.long, pair.short, update])) {
            expect(weatherVerdict(DAY, alerts, saves)).toEqual(CLEAR);
          }
        }
      }
    });

    it('a third Update of the same issuance that names both replaces both', () => {
      for (const [long, short] of pairs) {
        const pair = parallel(long, short);
        const third = successor(original, 'c', at('04:20'), {
          sent: at('04:00'), ends: at('04:30'), references: [ref(pair.long), ref(pair.short)] });
        for (const alerts of both([original, pair.long, pair.short, third])) {
          expect(weatherVerdict(DAY, alerts, saves)).toEqual(CLEAR);
        }
      }
    });

    it('a third Update of the same issuance that drops Bergen from one of them ends only that one (Neon za)', () => {
      for (const [long, short] of pairs) {
        for (const ends of [at('20:00'), 'garbage']) {
          // The branch it leaves alone runs to 9 AM, so ending it too would change the answer (CodeRabbit CLI at efd0104).
          const pair = { long: successor(original, long, at('04:00'), { ends, expires: 'garbage' }),
            short: successor(original, short, at('04:00'), { ends: at('09:00') }) };
          const third = successor(original, 'c', at('04:20'), {
            sent: at('04:00'), references: [ref(pair.long)], geocode: { UGC: ['NJZ108'] } });
          for (const alerts of both([original, pair.long, pair.short, third])) {
            expect(weatherVerdict(DAY, alerts, saves)).toEqual(leftOut(original.event, short));
          }
        }
      }
    });

    it('two Updates of one issuance that name each other both stay in effect', () => {
      for (const [long, short] of pairs) {
        const longer = successor(original, long, at('04:00'), {
          ends: at('20:00'), references: [ref(original), { identifier: short, sent: at('04:00') }] });
        const shorter = successor(original, short, at('04:00'), {
          ends: at('04:30'), references: [ref(original), { identifier: long, sent: at('04:00') }] });
        for (const alerts of both([original, longer, shorter])) {
          expect(weatherVerdict(DAY, alerts, saves)).toEqual(leftOut(original.event, long));
        }
      }
    });
  });

  it('a same-issuance Cancel later than an Update that dropped the place ends it at the Update time', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    const update = successor(original, 'drop', '2026-12-04T04:00:00-05:00', { sent, geocode: { UGC: ['NJZ108'] } });
    const cancel = successor(original, 'cancel', '2026-12-04T06:00:00-05:00', { sent, messageType: 'Cancel' });
    // Bergen ends at 4 AM when the Update leaves it out, not at the 6 AM Cancel.
    expect(weatherVerdict(DAY, [original, update, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, update, original], saves)).toEqual(CLEAR);
    // With no Update leaving Bergen out, the Cancel still ends it at 6 AM.
    expect(weatherVerdict(DAY, [original, cancel], saves)).toEqual(leftOut(original.event, original.id));
  });

  it('a Cancel does not keep a place listed after a later Update in its issuance drops it', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    const cancel = successor(original, 'cancel', '2026-12-04T04:00:00-05:00', { sent, messageType: 'Cancel' });
    const reopen = successor(original, 'reopen', '2026-12-04T04:10:00-05:00', { sent });
    const drop = successor(original, 'drop', '2026-12-04T04:20:00-05:00', {
      sent, geocode: { UGC: ['NJZ108'] }, references: [{ identifier: reopen.id, sent }],
    });
    // Bergen: original until 4:00, the reopened warning 4:10 to 4:20; nothing reaches 5 AM.
    expect(weatherVerdict(DAY, [original, cancel, reopen, drop], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [drop, reopen, cancel, original], saves)).toEqual(CLEAR);
  });

  it('a reference cycle through a Cancel does not stop an Update from replacing the message it names', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    const kept = successor(original, 'kept', '2026-12-04T04:00:00-05:00', {
      sent, references: [{ identifier: original.id, sent: original.sent }, { identifier: 'cancel', sent }],
    });
    const drop = successor(original, 'drop', '2026-12-04T04:10:00-05:00', {
      sent, geocode: { UGC: ['NJZ108'] }, references: [{ identifier: kept.id, sent }],
    });
    const cancel = successor(original, 'cancel', '2026-12-04T05:30:00-05:00', {
      sent, messageType: 'Cancel', geocode: { UGC: [] }, references: [{ identifier: drop.id, sent }],
    });
    // drop replaces kept and leaves Bergen out at 4:10. Counting the Cancel's reference would make a
    // loop (kept, cancel, drop), keep kept alive and end Bergen only at the 5:30 Cancel.
    expect(weatherVerdict(DAY, [original, kept, drop, cancel], saves)).toEqual(CLEAR);
  });

  it('an untimed Update that names a reference loop and another branch may have ended both (CodeRabbit CLI at a3e2b51)', () => {
    const sent = '2026-12-04T03:00:00-05:00';
    const first = warning({ id: 'loop-a', references: [{ identifier: 'loop-b', sent }] });
    const second = warning({ id: 'loop-b', references: [{ identifier: 'loop-a', sent }] });
    const other = warning({ id: 'other', geocode: { UGC: ['NJZ006'] } });
    const untimed = warning({
      id: 'untimed', messageType: 'Update', sent: 'garbage', effective: 'garbage', event: 'Winter Weather Advisory',
      geocode: { UGC: ['NJZ104', 'NJZ006'] },
      references: [first, second, other].map(({ id }) => ({ identifier: id, sent })),
    });
    // Without the Update, all three warnings count.
    expect(weatherVerdict(DAY, [first, second, other], saves).state).toBe('left_out');
    // It may have downgraded every one of them before 5 AM, so the day is held.
    expect(weatherVerdict(DAY, [first, second, other, untimed], saves).state).toBe('held');
    expect(weatherVerdict(DAY, [untimed, other, second, first], saves).state).toBe('held');
  });

  it('an Update that relists a place another Update of its issuance dropped leaves a gap (CodeRabbit CLI at 6227bda)', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    // At 4 AM one Update leaves Bergen out; a second one in the same issuance relists it from 10 PM.
    const drop = successor(original, 'drop', sent, { sent, geocode: { UGC: ['NJZ108'] } });
    const relist = successor(original, 'relist', '2026-12-04T22:00:00-05:00', {
      sent, ends: '2026-12-05T06:00:00-05:00', expires: '2026-12-05T06:00:00-05:00',
      references: [{ identifier: drop.id, sent }],
    });
    // Bergen is off from 4 AM to 10 PM, so nothing touches the 5 AM to 10 PM window.
    expect(weatherVerdict(DAY, [original, drop, relist], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [relist, drop, original], saves)).toEqual(CLEAR);
    // The same with a full-history references list.
    const fullHistory = { ...relist, references: [{ identifier: original.id, sent: original.sent }, { identifier: drop.id, sent }] };
    expect(weatherVerdict(DAY, [original, drop, fullHistory], saves)).toEqual(CLEAR);
    // A parallel Update that keeps Bergen without a drop before it still keeps the warning running.
    const kept = successor(original, 'kept', sent, { sent });
    expect(weatherVerdict(DAY, [original, drop, kept], saves)).toEqual(leftOut(original.event, kept.id));
  });

  it('a readable Cancel ends a named warning that sorts after it (CodeRabbit CLI at 6227bda)', () => {
    // The warning's sent time is unreadable, so it is placed at its 7 AM effective time, after the Cancel.
    const late = warning({
      sent: 'garbage', effective: '2026-12-04T07:00:00-05:00', onset: '2026-12-04T07:00:00-05:00',
    });
    const cancel = successor(late, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [late, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, late], saves)).toEqual(CLEAR);
    // A Cancel for another place does not end it.
    const elsewhere = { ...cancel, geocode: { UGC: ['NJZ006'] } };
    expect(weatherVerdict(DAY, [late, elsewhere], saves)).toEqual(leftOut(late.event, late.id));
  });

  it('a timed copy of a message wins over an unreadable copy with the same id (CodeRabbit CLI at 6227bda)', () => {
    // A warning that ended at 4:30 AM, plus a copy of it whose times are all unreadable.
    const timed = warning({ ends: '2026-12-04T04:30:00-05:00', expires: '2026-12-04T04:30:00-05:00' });
    const untimed = warning({ sent: 'garbage', effective: 'garbage', ends: null, expires: 'garbage' });
    expect(weatherVerdict(DAY, [timed, untimed], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [untimed, timed], saves)).toEqual(CLEAR);
    // With no timed copy, the unreadable warning still holds the day.
    expect(weatherVerdict(DAY, [untimed], saves).state).toBe('held');

    // A 6 AM downgrade ends a warning that ran from 3 AM; an unreadable copy of the downgrade does not make that end unsure.
    const original = warning();
    const downgrade = successor(original, 'downgrade', '2026-12-04T06:00:00-05:00', { event: 'Winter Weather Advisory' });
    const downgradeCopy = { ...downgrade, sent: 'garbage', effective: 'garbage' };
    expect(weatherVerdict(DAY, [original, downgrade, downgradeCopy], saves)).toEqual(leftOut(original.event, original.id));
    expect(weatherVerdict(DAY, [downgradeCopy, original, downgrade], saves)).toEqual(leftOut(original.event, original.id));
  });

  it('a later downgrade also ends the warning an earlier Update replaced (CodeRabbit CLI at ef093cb)', () => {
    // A warning to 7 AM; a 4 AM Update moves it to an 8 AM start; a 4:30 AM Advisory replaces that Update.
    const original = warning({ ends: '2026-12-04T07:00:00-05:00', expires: '2026-12-04T07:00:00-05:00' });
    const moved = successor(original, 'moved', '2026-12-04T08:00:00-05:00', {
      sent: '2026-12-04T04:00:00-05:00', onset: '2026-12-04T08:00:00-05:00',
      ends: '2026-12-04T20:00:00-05:00', expires: '2026-12-04T20:00:00-05:00',
    });
    const advisory = successor(moved, 'advisory', '2026-12-04T04:30:00-05:00', { event: 'Winter Weather Advisory' });
    // From 4:30 AM no warning is in force, so the original stops then too.
    expect(weatherVerdict(DAY, [original, moved, advisory], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [advisory, moved, original], saves)).toEqual(CLEAR);
    // The same when the 4:30 AM Update simply leaves Bergen out.
    const dropped = { ...advisory, event: 'Winter Storm Warning', geocode: { UGC: ['NJZ108'] } };
    expect(weatherVerdict(DAY, [original, moved, dropped], saves)).toEqual(CLEAR);
  });

  it('an earlier Cancel of an Update also ends the warning that Update replaced (CodeRabbit CLI at 5808019)', () => {
    // A warning due at 6 AM; an Update with an unreadable sent time moves it to 7 AM; a 4:30 AM Cancel names the
    // Update, so the Update came first and the Cancel ended everything at 4:30, before the 6 AM start.
    const original = warning({ onset: '2026-12-04T06:00:00-05:00' });
    const moved = successor(original, 'moved', '2026-12-04T07:00:00-05:00', {
      sent: 'garbage', onset: '2026-12-04T07:00:00-05:00',
    });
    const cancel = successor(moved, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [original, moved, cancel], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancel, moved, original], saves)).toEqual(CLEAR);
    // A Cancel for another place leaves Bergen's warning running.
    const elsewhere = { ...cancel, geocode: { UGC: ['NJZ006'] } };
    expect(weatherVerdict(DAY, [original, moved, elsewhere], saves).state).toBe('left_out');
    // The same when the Update leaves Bergen out and a Cancel with no places names it.
    const dropped = { ...moved, geocode: { UGC: ['NJZ108'] } };
    const cancelAll = { ...cancel, references: [{ identifier: dropped.id, sent: dropped.sent }], geocode: { UGC: [] } };
    expect(weatherVerdict(DAY, [original, dropped, cancelAll], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [cancelAll, dropped, original], saves)).toEqual(CLEAR);
  });

  it('a Cancel that ends an Update also ends the warning it replaced at the time the Update was dropped, if earlier (CodeRabbit CLI at f372fcb)', () => {
    // A 3 AM Bergen warning; a 3:30 AM Update moves it to 7 AM. The 4:20 AM issuance replaces that Update
    // without Bergen and cancels it from 6:30 AM. Bergen ended at 4:20, before the 5 AM window.
    const original = warning();
    const moved = successor(original, 'moved', '2026-12-04T07:00:00-05:00', { sent: '2026-12-04T03:30:00-05:00' });
    const sent = '2026-12-04T04:20:00-05:00';
    const drop = successor(moved, 'drop', '2026-12-04T04:20:00-05:00', { geocode: { UGC: ['NJZ108'] } });
    for (const UGC of [['NJZ104'], []]) {
      const cancel = successor(moved, 'cancel', '2026-12-04T06:30:00-05:00', { sent, messageType: 'Cancel', geocode: { UGC } });
      expect(weatherVerdict(DAY, [original, moved, drop, cancel], saves), UGC.join()).toEqual(CLEAR);
      expect(weatherVerdict(DAY, [cancel, drop, moved, original], saves), UGC.join()).toEqual(CLEAR);
    }
  });

  it('a warning with an unreadable sent time is not proof it ran when a message with no time names it (CodeRabbit CLI at f372fcb)', () => {
    // Taking effect at 6 AM says nothing about when it was issued, so an untimed Cancel may have come before 6.
    const held = { state: 'held', gapStart: START, gapEnd: END, reason: 'unreadable_alert' };
    const sixAm = warning({ sent: 'garbage', effective: '2026-12-04T06:00:00-05:00' });
    const untimedCancel = warning({
      id: 'cancel', messageType: 'Cancel', sent: 'garbage', effective: 'garbage', geocode: { UGC: [] },
      references: [{ identifier: sixAm.id, sent: sixAm.sent }],
    });
    expect(weatherVerdict(DAY, [sixAm, untimedCancel], saves)).toEqual({ ...held, gapStart: START + HOUR });
    const noon = START + 7 * HOUR;
    expect(warningActiveToday(DAY, [sixAm, untimedCancel], noon, noon)).toBe(false);
    // Without the untimed message it still counts.
    expect(weatherVerdict(DAY, [sixAm], saves)).toEqual(leftOut(sixAm.event, sixAm.id));
  });

  it('a no-place Cancel ends every warning that descends from the message it names, even through a reference loop', () => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    // One issuance: a (Bergen) names b and then the original; b (Hudson) names a. Bergen is checked first.
    const sent = '2026-12-04T03:30:00-05:00';
    const a = successor(original, 'a', '2026-12-04T03:30:00-05:00', {
      sent, geocode: { UGC: ['NJZ104'] },
      references: [{ identifier: 'b', sent }, { identifier: original.id, sent: original.sent }],
    });
    const b = successor(original, 'b', '2026-12-04T03:40:00-05:00', {
      sent, geocode: { UGC: ['NJZ006'] }, references: [{ identifier: a.id, sent }],
    });
    const cancel = successor(original, 'cancel', '2026-12-04T04:00:00-05:00', { messageType: 'Cancel', geocode: { UGC: [] } });
    expect(weatherVerdict(DAY, [original, a, b, cancel], saves)).toEqual(CLEAR);
  });

  it('a downgrade to an Advisory does not keep a place listed against a same-issuance Update that drops it', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    const drop = successor(original, 'drop', '2026-12-04T04:00:00-05:00', { sent, geocode: { UGC: ['NJZ108'] } });
    const advisory = successor(original, 'advisory', '2026-12-04T06:00:00-05:00', { sent, event: 'Winter Weather Advisory' });
    // Bergen ends at 4 AM when the Update leaves it out; the 6 AM Advisory opens nothing.
    expect(weatherVerdict(DAY, [original, drop, advisory], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [advisory, drop, original], saves)).toEqual(CLEAR);
  });

  it('an earlier downgrade does not keep a reopened place listed after a later Update drops it', () => {
    const original = warning();
    const sent = '2026-12-04T04:00:00-05:00';
    const downgrade = successor(original, 'downgrade', '2026-12-04T04:00:00-05:00', { sent, event: 'Winter Weather Advisory' });
    // The reopen names the original, not the downgrade, so nothing replaces the downgrade.
    const reopen = successor(original, 'reopen', '2026-12-04T04:10:00-05:00', { sent });
    const drop = successor(original, 'drop', '2026-12-04T04:20:00-05:00', {
      sent, geocode: { UGC: ['NJZ108'] }, references: [{ identifier: reopen.id, sent }],
    });
    expect(weatherVerdict(DAY, [original, downgrade, reopen, drop], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [drop, reopen, downgrade, original], saves)).toEqual(CLEAR);
  });

  it('an Update that names itself still keeps the places it lists', () => {
    const original = warning();
    const time = '2026-12-04T04:00:00-05:00';
    const update = successor(original, 'self', time, {
      references: [{ identifier: original.id, sent: original.sent }, { identifier: 'self', sent: time }],
    });
    expect(weatherVerdict(DAY, [original, update], saves)).toEqual(leftOut(original.event, 'self'));
  });

  it('drops Bergen when the only update lists an untracked zone', () => {
    const original = warning();
    const update = successor(original, 'outside', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ108'] } });
    expect(weatherVerdict(DAY, [original, update], saves)).toEqual(CLEAR);
  });

  it('keeps Hudson active when a later cancellation references only the Bergen branch', () => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, ends: '2026-12-04T23:00:00-05:00' });
    const time = '2026-12-04T04:00:00-05:00';
    const bergen = successor(original, 'bergen', time, { geocode: { UGC: ['NJZ104'] } });
    const hudson = successor(original, 'hudson', time, { geocode: { UGC: ['NJZ006'] } });
    const cancel = successor(bergen, 'cancel', '2026-12-04T06:00:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [cancel, hudson, original, bergen], saves))
      .toEqual(leftOut(original.event, bergen.id, hudson.id));
    // With Bergen cancelled before the window, only Hudson can make this a storm day.
    const earlierCancel = { ...cancel, sent: '2026-12-04T04:59:00-05:00', effective: '2026-12-04T04:59:00-05:00' };
    expect(weatherVerdict(DAY, [earlierCancel, hudson, original, bergen], saves)).toEqual(leftOut(original.event, hudson.id));
  });

  it('keeps Hudson active when a later Bergen update lists every earlier message in its references', () => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, ends: '2026-12-04T23:00:00-05:00' });
    const time = '2026-12-04T04:00:00-05:00';
    const bergen = successor(original, 'bergen', time, { geocode: { UGC: ['NJZ104'] } });
    const hudson = successor(original, 'hudson', time, { geocode: { UGC: ['NJZ006'] } });
    const fullHistory = [{ identifier: original.id, sent: original.sent }, { identifier: bergen.id, sent: bergen.sent }];
    // Bergen's next update replaces both earlier Bergen messages and ends before the 5 AM window; Hudson was not replaced.
    const bergenUpdate = successor(bergen, 'bergen-update', '2026-12-04T04:30:00-05:00', {
      references: fullHistory, ends: '2026-12-04T04:45:00-05:00',
    });
    expect(weatherVerdict(DAY, [bergenUpdate, hudson, original, bergen], saves)).toEqual(leftOut(original.event, hudson.id));
    // A real drop still works: an update that names the original as its newest reference and omits Hudson ends it.
    const drop = successor(original, 'drop', '2026-12-04T04:30:00-05:00', { geocode: { UGC: ['NJZ104'] }, ends: '2026-12-04T04:45:00-05:00' });
    expect(weatherVerdict(DAY, [original, drop], saves)).toEqual(CLEAR);
  });

  it('keeps a sibling branch that took over Bergen when a Cancel lists Bergen but names only the old branch', () => {
    const original = warning();
    const oldBranch = successor(original, 'old-branch', '2026-12-04T04:00:00-05:00', {});
    const sibling = successor(original, 'sibling', '2026-12-04T04:10:00-05:00', {});
    const cancel = successor(oldBranch, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [original, oldBranch, sibling, cancel], saves)).toEqual(leftOut(original.event, sibling.id));
    // A Cancel that names the original still ends every branch that came from it.
    const cancelAll = successor(original, 'cancel-all', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [original, oldBranch, sibling, cancelAll], saves)).toEqual(CLEAR);
  });

  it('lets an Update end Bergen by leaving it out when a same-time Cancel lists Bergen but names only an old branch', () => {
    const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, ends: '2026-12-04T23:00:00-05:00' });
    const oldBranch = successor(original, 'old-branch', '2026-12-04T04:00:00-05:00', {});
    const sibling = successor(original, 'sibling', '2026-12-04T04:10:00-05:00', {});
    const time = '2026-12-04T04:30:00-05:00';
    const drop = successor(sibling, 'drop', time, { geocode: { UGC: ['NJZ006'] } });
    const staleCancel = successor(oldBranch, 'stale-cancel', time, { messageType: 'Cancel', geocode: { UGC: ['NJZ104'] } });
    expect(weatherVerdict(DAY, [original, oldBranch, sibling, drop, staleCancel], saves)).toEqual(leftOut(original.event, drop.id));
  });

  it('ends the warning when the update downgrades Bergen to an advisory', () => {
    const original = warning();
    const update = successor(original, 'advisory', '2026-12-04T04:00:00-05:00', { event: 'Winter Weather Advisory' });
    expect(weatherVerdict(DAY, [original, update], saves)).toEqual(CLEAR);
  });

  it('drops an omitted place at the earliest time of the same-issuance messages that replace its warning', () => {
    const original = warning();
    const early = successor(original, 'early', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ108'] } });
    const late = successor(original, 'late', '2026-12-04T06:00:00-05:00', {
      sent: '2026-12-04T09:00:00Z', geocode: { UGC: ['NJZ108'] },
      references: [{ identifier: original.id, sent: original.sent }, { identifier: early.id, sent: early.sent }],
    });
    // Both split messages replace the original, so Bergen ends at the earlier one (4 AM).
    expect(weatherVerdict(DAY, [late, early, original], saves)).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [original, early, late], saves)).toEqual(CLEAR);
  });

  it('does not end an omitted place at the time of a same-issuance message that does not replace its warning', () => {
    const original = warning();
    const unrelated = successor(original, 'unrelated', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ108'] }, references: [] });
    const late = successor(original, 'late', '2026-12-04T06:00:00-05:00', {
      sent: '2026-12-04T09:00:00Z', geocode: { UGC: ['NJZ108'] },
      references: [{ identifier: original.id, sent: original.sent }, { identifier: unrelated.id, sent: unrelated.sent }],
    });
    // Only the 6 AM Update replaces the Bergen warning, so Bergen runs until 6 AM.
    expect(weatherVerdict(DAY, [late, unrelated, original], saves)).toEqual(leftOut(original.event, original.id));
    expect(weatherVerdict(DAY, [original, unrelated, late], saves)).toEqual(leftOut(original.event, original.id));
  });

  it('emits one warning ID when the same message covers multiple places', () => {
    const alert = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] } });
    expect(weatherVerdict(DAY, [alert], saves)).toEqual(leftOut(alert.event, alert.id));
  });

  it.each([
    ['04:00:00', 'clear'],
    ['11:00:00', 'left_out'],
  ])('uses the %s update to end the Bergen part of a warning', (time, expected) => {
    const original = warning();
    const update = successor(original, 'dropped-bergen', `2026-12-04T${time}-05:00`, { geocode: { UGC: ['NYZ034'] } });
    expect(weatherVerdict(DAY, [update, original], saves))
      .toEqual(expected === 'clear' ? CLEAR : leftOut(original.event, original.id));
  });

  it('follows transitive references, deduplicates archived copies and keeps only overlapping message IDs', () => {
    const original = warning();
    const update = successor(original, 'update', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJC003'] } });
    const next = successor(update, 'next', '2026-12-04T11:00:00-05:00', { geocode: { UGC: ['NYC061'] } });
    expect(weatherVerdict(DAY, [next, update, original, next, update], saves))
      .toEqual(leftOut(original.event, update.id, next.id));
  });

  it('links an update and cancellation through a reference missing from the supplied messages', () => {
    const original = warning();
    const update = successor(original, 'update', '2026-12-04T04:00:00-05:00', {});
    const cancel = successor(original, 'cancel', '2026-12-04T04:59:00-05:00', { messageType: 'Cancel' });
    expect(weatherVerdict(DAY, [cancel, update], saves)).toEqual(CLEAR);
  });

  it('holds an interior two-hour gap and accepts exactly one hour, even with unordered duplicate saves', () => {
    const gap = saves.filter((time) => time !== START + 2 * HOUR);
    expect(weatherVerdict(DAY, [], gap))
      .toEqual({ state: 'held', gapStart: START + HOUR, gapEnd: START + 3 * HOUR, reason: 'save_gap' });
    expect(weatherVerdict(DAY, [], [...saves, START + HOUR].reverse())).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [], [...gap, START + 2 * HOUR + 1])).toEqual({
      state: 'held', gapStart: START + HOUR, gapEnd: START + 2 * HOUR + 1, reason: 'save_gap',
    });
  });

  it('clips leading and trailing gaps to the window and holds an empty day', () => {
    expect(weatherVerdict(DAY, [], [START - HOUR, ...saves.slice(2)]))
      .toEqual({ state: 'held', gapStart: START, gapEnd: START + 2 * HOUR, reason: 'save_gap' });
    expect(weatherVerdict(DAY, [], [...saves.slice(0, -2), END + HOUR]))
      .toEqual({ state: 'held', gapStart: END - 2 * HOUR, gapEnd: END, reason: 'save_gap' });
    expect(weatherVerdict(DAY, [], [])).toEqual({ state: 'held', gapStart: START, gapEnd: END, reason: 'save_gap' });
  });

  it('uses a saved gap decision and still reports an observed warning', () => {
    const alert = warning();
    expect(weatherVerdict(DAY, [], [], { decision: 'counted' })).toEqual(CLEAR);
    expect(weatherVerdict(DAY, [], [], { decision: 'left_out' })).toEqual({ state: 'left_out', warnings: [] });
    expect(weatherVerdict(DAY, [alert], [], { decision: 'counted' })).toEqual(leftOut(alert.event, alert.id));
  });

  it('uses the fixed pre-archive record from November 8 through November 25 inclusive', () => {
    const dates = Array.from({ length: 18 }, (_, i) => `202611${String(i + 8).padStart(2, '0')}`);
    expect([...PRE_ARCHIVE_CLEAR]).toEqual(dates);
    const contradictoryFixture = warning({ effective: '2026-11-08T00:00:00-05:00', ends: '2026-11-26T22:00:00-05:00' });
    for (const date of dates) expect(weatherVerdict(date, [contradictoryFixture], [])).toEqual(CLEAR);
    expect(weatherVerdict('20261107', [], []).state).toBe('held');
    expect(weatherVerdict('20261126', [], []).state).toBe('held');
  });

  it.each([
    ['20260308', '2026-03-08T09:00:00Z', '2026-03-09T02:00:00Z'],
    ['20261101', '2026-11-01T10:00:00Z', '2026-11-02T03:00:00Z'],
  ])('uses 5 AM through 10 PM Eastern on clock-change date %s', (date, startUtc, endUtc) => {
    const start = Date.parse(startUtc);
    const end = Date.parse(endUtc);
    const justBefore = warning({ id: 'just-before', effective: new Date(start - 1).toISOString(), ends: startUtc });
    const first = warning({ effective: startUtc, ends: new Date(start + 1).toISOString() });
    const last = warning({ effective: new Date(end - 1).toISOString(), ends: endUtc });
    const justAfter = warning({ id: 'just-after', effective: endUtc, ends: new Date(end + 1).toISOString() });
    expect(weatherVerdict(date, [], [])).toEqual({ state: 'held', gapStart: start, gapEnd: end, reason: 'save_gap' });
    for (const alert of [first, last]) {
      expect(weatherVerdict(date, [alert], [])).toEqual(leftOut(alert.event, alert.id));
    }
    expect(weatherVerdict(date, [justBefore, justAfter], hourlySaves(start))).toEqual(CLEAR);
    for (const alert of [justBefore, justAfter]) expect(weatherVerdict(date, [alert], hourlySaves(start)), alert.id).toEqual(CLEAR);
  });
});

describe('warning line for today', () => {
  const now = Date.parse('2026-12-04T15:00:00-05:00');

  it('shows a warning that began at 2 PM or one that ended at noon', () => {
    const afternoon = warning({ onset: '2026-12-04T14:00:00-05:00' });
    const morning = warning({ ends: '2026-12-04T12:00:00-05:00' });
    expect(warningActiveToday(DAY, [afternoon], now, now)).toBe(true);
    expect(warningActiveToday(DAY, [morning], now, now - HOUR)).toBe(true);
    expect(warningActiveToday(DAY, [afternoon], now - 2 * HOUR, now - 2 * HOUR)).toBe(false);
    expect(warningActiveToday(DAY, [afternoon], now - HOUR, now - HOUR)).toBe(true);
  });

  it('hides the line before 5 AM or when the alert save is stale or missing', () => {
    const alert = warning();
    expect(warningActiveToday(DAY, [alert], START - 1, START - 1)).toBe(false);
    expect(warningActiveToday(DAY, [alert], START, START)).toBe(true);
    expect(warningActiveToday(DAY, [alert], now, now - HOUR - 1)).toBe(false);
    expect(warningActiveToday(DAY, [alert], now, null)).toBe(false);
  });

  it('hides the line after a cancellation before onset, a geographic update before 5 AM, or an end at 4:59 AM', () => {
    const original = warning({ onset: '2026-12-04T06:00:00-05:00' });
    const cancel = successor(original, 'cancel', '2026-12-04T05:59:00-05:00', { messageType: 'Cancel' });
    const update = successor(original, 'update', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NYZ034'] } });
    const overnight = warning({ ends: '2026-12-04T04:59:00-05:00' });
    expect(warningActiveToday(DAY, [original, cancel], now, now)).toBe(false);
    expect(warningActiveToday(DAY, [original, update], now, now)).toBe(false);
    expect(warningActiveToday(DAY, [overnight], now, now)).toBe(false);
  });

  it('never extends the window past 10 PM', () => {
    const afterHours = warning({ onset: '2026-12-04T22:00:00-05:00', ends: '2026-12-05T01:00:00-05:00' });
    expect(warningActiveToday(DAY, [afterHours], END + HOUR, END + HOUR)).toBe(false);
    expect(warningActiveToday(DAY, [warning()], END + HOUR, END + HOUR)).toBe(true);
  });

  describe('partial cancels and split messages (Neon review o)', () => {
    const both = () => warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, ends: '2026-12-04T23:00:00-05:00' });
    const ref = (m: NwsAlertProperties) => ({ identifier: m.id, sent: m.sent });

    it('a Hudson-only Cancel with no sibling Update leaves Bergen active', () => {
      const original = both();
      const cancel = successor(original, 'cancel', '2026-12-04T04:00:00-05:00', { messageType: 'Cancel', geocode: { UGC: ['NJZ006'] } });
      expect(weatherVerdict(DAY, [original, cancel], saves)).toEqual(leftOut(original.event, original.id));
    });

    it('a Cancel for a zone Dale does not track leaves Bergen active', () => {
      const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ108'] }, ends: '2026-12-04T23:00:00-05:00' });
      const cancel = successor(original, 'cancel', '2026-12-04T04:00:00-05:00', { messageType: 'Cancel', geocode: { UGC: ['NJZ108'] } });
      expect(weatherVerdict(DAY, [original, cancel], saves)).toEqual(leftOut(original.event, original.id));
    });

    it('a split Update and Cancel one second apart keep Bergen', () => {
      const original = both();
      const bergen = successor(original, 'bergen', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ104'] } });
      const cancel = successor(original, 'cancel', '2026-12-04T04:00:01-05:00', { messageType: 'Cancel', geocode: { UGC: ['NJZ006'] } });
      expect(weatherVerdict(DAY, [cancel, original, bergen], saves)).toEqual(leftOut(original.event, bergen.id));
    });

    it('two split Updates one second apart keep Bergen after Hudson is cancelled', () => {
      const original = both();
      const bergen = successor(original, 'bergen', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ104'] } });
      const hudson = successor(original, 'hudson', '2026-12-04T04:00:01-05:00', { geocode: { UGC: ['NJZ006'] } });
      const cancel = successor(hudson, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel', geocode: { UGC: ['NJZ006'] } });
      expect(weatherVerdict(DAY, [original, bergen, hudson, cancel], saves)).toEqual(leftOut(original.event, bergen.id));
    });

    it('a Cancel with no places ends only the branch it names', () => {
      const original = both();
      const time = '2026-12-04T04:00:00-05:00';
      const bergen = successor(original, 'bergen', time, { geocode: { UGC: ['NJZ104'] } });
      const hudson = successor(original, 'hudson', time, { geocode: { UGC: ['NJZ006'] } });
      const cancel = successor(bergen, 'cancel', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel', geocode: { UGC: [] } });
      expect(weatherVerdict(DAY, [original, bergen, hudson, cancel], saves)).toEqual(leftOut(original.event, hudson.id));
      // One that names no active branch (here, only the original) ends the whole warning.
      const all = successor(original, 'all', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel', geocode: { UGC: [] } });
      expect(weatherVerdict(DAY, [original, bergen, hudson, all], saves)).toEqual(CLEAR);
    });

    it('a Cancel and an Update for the same place at the same moment give one answer, whatever their ids', () => {
      const original = warning();
      const time = '2026-12-04T04:00:00-05:00';
      const make = (cancelId: string, updateId: string) => [
        original,
        successor(original, cancelId, time, { messageType: 'Cancel' }),
        successor(original, updateId, time, {}),
      ];
      expect(weatherVerdict(DAY, make('a-cancel', 'z-update'), saves)).toEqual(CLEAR);
      expect(weatherVerdict(DAY, make('z-cancel', 'a-update'), saves)).toEqual(CLEAR);
    });

    it('a references list that skips a middle message cannot end the other branch', () => {
      const m1 = both();
      const split = '2026-12-04T03:30:00-05:00';
      const b2 = successor(m1, 'b2', split, { geocode: { UGC: ['NJZ104'] } });
      const h2 = successor(m1, 'h2', split, { geocode: { UGC: ['NJZ006'] } });
      const m3 = successor(b2, 'm3', '2026-12-04T03:45:00-05:00', {});
      const m4 = successor(m3, 'm4', '2026-12-04T04:00:00-05:00', {
        event: 'Winter Weather Advisory', references: [ref(m1), ref(m3)],
      });
      expect(weatherVerdict(DAY, [m1, b2, h2, m3, m4], saves)).toEqual(leftOut(m1.event, h2.id));
      // Even when the advisory also lists Hudson, naming the shared original beside m3 does not end Hudson's
      // own branch (CodeRabbit CLI at 1d2ea75); naming only the original takes Hudson over.
      const both4 = { ...m4, geocode: { UGC: ['NJZ104', 'NJZ006'] } };
      expect(weatherVerdict(DAY, [m1, b2, h2, m3, both4], saves)).toEqual(leftOut(m1.event, h2.id));
      expect(weatherVerdict(DAY, [both4, m3, h2, b2, m1], saves)).toEqual(leftOut(m1.event, h2.id));
      expect(weatherVerdict(DAY, [m1, b2, h2, m3, { ...both4, references: [ref(m1)] }], saves)).toEqual(CLEAR);
    });
  });

  describe('no-place Cancels and sibling Cancel times (Neon review p)', () => {
    const both = () => warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, ends: '2026-12-04T23:00:00-05:00' });

    it('a no-place Cancel naming a branch that already ended leaves the other branch active', () => {
      const original = both();
      const time = '2026-12-04T04:00:00-05:00';
      const bergen = successor(original, 'bergen', time, { geocode: { UGC: ['NJZ104'] } });
      const hudson = successor(original, 'hudson', time, { geocode: { UGC: ['NJZ006'] } });
      const endBergen = successor(bergen, 'end-bergen', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel' });
      const late = successor(bergen, 'late', '2026-12-04T04:45:00-05:00', { messageType: 'Cancel', geocode: { UGC: [] } });
      expect(weatherVerdict(DAY, [original, bergen, hudson, endBergen, late], saves)).toEqual(leftOut(original.event, hudson.id));
    });

    it('a no-place Cancel naming the original ends a child Update that sorted before its parent (Neon review q)', () => {
      // The child is sent a minute before its parent, so it sorts first (CodeRabbit CLI at 73a6d16).
      const original = both();
      const parent = successor(original, 'parent', '2026-12-04T04:10:00-05:00', { sent: '2026-12-04T04:00:00-05:00', geocode: { UGC: ['NJZ006'] } });
      const child = successor(parent, 'child', '2026-12-04T04:00:00-05:00', { sent: '2026-12-04T03:59:00-05:00', geocode: { UGC: ['NJZ104'] } });
      const end = successor(original, 'end', '2026-12-04T04:30:00-05:00', { messageType: 'Cancel', geocode: { UGC: [] } });
      expect(weatherVerdict(DAY, [original, child, parent], saves).state).toBe('left_out');
      expect(weatherVerdict(DAY, [original, child, parent, end], saves)).toEqual(CLEAR);
      expect(weatherVerdict(DAY, [end, parent, child, original], saves)).toEqual(CLEAR);
    });

    it('a place an Update leaves out ends at the Update time, not a sibling Cancel time', () => {
      // Bergen and Hudson get their own branches at 4:00, both starting at 9:40. The Hudson Cancel (9:30)
      // and the Update that drops Bergen (10:00) share one sent time; Bergen must run 9:40 to 10:00, not
      // end at 9:30 before it began, and Hudson never starts.
      const original = warning({ geocode: { UGC: ['NJZ104', 'NJZ006'] }, onset: '2026-12-04T09:40:00-05:00', ends: '2026-12-04T23:00:00-05:00' });
      const bergen = successor(original, 'bergen', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ104'] } });
      const hudson = successor(original, 'hudson', '2026-12-04T04:00:00-05:00', { geocode: { UGC: ['NJZ006'] } });
      const sent = '2026-12-04T09:00:00-05:00';
      const cancel = successor(hudson, 'cancel', '2026-12-04T09:30:00-05:00', { sent, messageType: 'Cancel', geocode: { UGC: ['NJZ006'] } });
      const update = successor(bergen, 'update', '2026-12-04T10:00:00-05:00', { sent, geocode: { UGC: ['NJZ108'] } });
      expect(weatherVerdict(DAY, [original, bergen, hudson, cancel, update], saves)).toEqual(leftOut(original.event, 'bergen'));
      expect(weatherVerdict(DAY, [update, cancel, hudson, bergen, original], saves)).toEqual(leftOut(original.event, 'bergen'));
    });

    it('two Updates of one issuance that do not replace each other both count, whatever their ids', () => {
      // Both replace the original and list Bergen; one ends at 4:30, the other at 8 PM. The 8 PM one
      // leaves the day out whichever id sorts first.
      const original = warning({ ends: '2026-12-04T23:00:00-05:00' });
      for (const [short, long] of [['a', 'b'], ['b', 'a']] as const) {
        const brief = successor(original, short, '2026-12-04T04:00:00-05:00', { ends: '2026-12-04T04:30:00-05:00' });
        const lasting = successor(original, long, '2026-12-04T04:00:00-05:00', { ends: '2026-12-04T20:00:00-05:00' });
        expect(weatherVerdict(DAY, [original, brief, lasting], saves)).toEqual(leftOut(original.event, long));
        expect(weatherVerdict(DAY, [lasting, brief, original], saves)).toEqual(leftOut(original.event, long));
      }
    });

    it('a place an Update leaves out ends at its own replacing Update time, not an unrelated same-issuance Update', () => {
      // A Hudson-only Update at 9:30 does not replace the Bergen warning; only the 10:00 Update does.
      const original = warning({
        geocode: { UGC: ['NJZ104'] }, effective: '2026-12-04T09:40:00-05:00',
        onset: '2026-12-04T09:40:00-05:00', ends: '2026-12-04T23:00:00-05:00',
      });
      const sent = '2026-12-04T09:00:00-05:00';
      const hudson = successor(original, 'hudson', '2026-12-04T09:30:00-05:00', { sent, geocode: { UGC: ['NJZ006'] }, references: [] });
      // The 10:00 Update names both, so all three share one chain (CodeRabbit CLI at efd0104).
      const update = successor(original, 'update', '2026-12-04T10:00:00-05:00', { sent, geocode: { UGC: ['NJZ108'] },
        references: [{ identifier: original.id, sent: original.sent }, { identifier: hudson.id, sent }] });
      // The Hudson Update is a warning of its own (9:30 to 11 PM), so it is listed too.
      expect(weatherVerdict(DAY, [original, hudson, update], saves)).toEqual(leftOut(original.event, original.id, hudson.id));
      expect(weatherVerdict(DAY, [update, hudson, original], saves)).toEqual(leftOut(original.event, original.id, hudson.id));
    });
  });
});
