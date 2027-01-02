import { describe, expect, it } from 'vitest';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { CARRY_MS, MAX_POLL_GAP, carriedStops, dayWindow, finishDay, foldPoll, isRush, matchContext, newWork, type TroubleBatch, type TroubleWork } from '../../worker/transit-trouble-reducer';
import { yesterday } from '../../worker/stats-store';
import { updateSummary } from '../../worker/transit-trouble-summary';
import { replayPreroll } from '../../worker/transit-trouble';

import { batch, date, east, fixture, gpsBatch, gpsFixture, point, service, STOP, TRIP, VEHICLE } from '../helpers/transitTrouble';

function horizon(ds = fixture(), d = date, work = newWork()) {
  const window = dayWindow(d), context = matchContext(ds);
  return {
    window, work,
    poll(t: number, points: ReturnType<typeof point>[] = [], stops: ReturnType<typeof point>[] = [], options?: Partial<TroubleBatch>) {
      foldPoll(work, window, t, batch(ds, t, points, stops, options), context);
    },
    result: () => finishDay(work, d, window),
  };
}
function dailyWith(delay: number, ds = fixture()) {
  const run = horizon(ds), at = east('08:00:00') + delay;
  run.poll(at - 30_000);
  run.poll(at, [point(at)], [point(at)]);
  return run;
}

describe('Transit Trouble measurement, Eastern days and coverage', () => {
  it('1: deduplicates 100 repeats, trip switches, daily thresholds and the peak within a poll', () => {
    const schedule = fixture(undefined, [service(8 * 3600), service(8 * 3600 + 20 * 60, 'other')]);
    const run = dailyWith(600_000, schedule);
    const base = east('08:10:00');
    for (let i = 1; i <= 100; i++) {
      const t = base + i * 30_000, p = point(t, date, i <= 50 ? TRIP : 'other');
      run.poll(t, [p, p], i === 1 || i === 51 ? [p] : []);
    }
    const one = run.result();
    expect(one).toMatchObject({ busesSeen: 1, peak: 1, late5: 1, late10: 1, stopSamples: 2 });
    const otherAt = base + 101 * 30_000;
    run.poll(otherAt, [point(otherAt, date, TRIP, 'SYNTH_SECOND_BUS')]);
    expect(run.result()).toMatchObject({ busesSeen: 2, peak: 1 });
    run.poll(otherAt + 30_000, [point(otherAt + 30_000), point(otherAt + 30_000, date, 'other', 'SYNTH_SECOND_BUS')]);
    expect(run.result()).toMatchObject({ busesSeen: 2, peak: 2 });
    const d2 = horizon(fixture(), '20261202'), at = east('08:00:00', '2026-12-02');
    d2.poll(at, [point(at, '20261202')]);
    const first = updateSummary(undefined, one, undefined, base, { peak: 1, worstDelayMs: 600_000 });
    expect(updateSummary(first, d2.result(), undefined, at, { peak: 1, worstDelayMs: 600_000 }).running.busDays).toBe(2);
  });

  it('2: an NJ Transit clock up to 30 s ahead of ours still counts, as the collector accepts it (Codex review on #380)', () => {
    const at = east('08:05:00');
    for (const skew of [20_000, 30_000]) {
      const run = horizon(), t = at, early = point(t + skew);
      run.poll(t - 30_000);
      run.poll(t, [early], [], {
        quality: { source: LIVE_SOURCE, generatedAt: t + skew, feedState: 'ok', censusAvailable: true, conflicts: 0 },
      });
      // The census keeps the agency time; the stop record clamps it to receipt and keeps it as sourceAt.
      const stop = batch(fixture(), t + 30_000, [point(t + 30_000 + skew)], [point(t + 30_000)]);
      const record = stop.records[0] as { observation: Record<string, unknown> };
      record.observation = { ...record.observation, sourceAt: t + 30_000 + skew };
      foldPoll(run.work, run.window, t + 30_000, stop, matchContext(fixture()));
      expect(run.result()).toMatchObject({ busesSeen: 1, stopSamples: 1 });
    }
    // Beyond the collector's 30 s allowance it is still refused, and the day cannot claim a count.
    const late = horizon();
    late.poll(at - 30_000);
    late.poll(at, [point(at + 35_000)]);
    expect(late.result()).toMatchObject({ busesSeen: null, coverage: { exclusions: 1 } });
  });

  it('2: independent oracle for the first official 8:05 sample against an 8:00 arrival', () => {
    const report = dailyWith(5 * 60 * 1000).result();
    expect(report.worstDelayMinutes).toBe(5);
    expect(report).toMatchObject({ late5: 1, late10: 0, measuredBuses: 1, worstDelayMs: 300_000, stopSamples: 1 });
  });

  it.each([
    [299_999, 0, 0, 5], [300_000, 1, 0, 5], [599_999, 1, 0, 10], [600_000, 1, 1, 10], [-30_000, 0, 0, null],
  ])('2: exact threshold for a %i ms delay', (offset, five, ten, minutes) => {
    expect(dailyWith(offset).result()).toMatchObject({ late5: five, late10: ten, worstDelayMinutes: minutes });
  });

  it('2: excludes missing/estimated arrivals, lag after a gap, conflicting matches and predictions', () => {
    const missing = { ...service(8 * 3600), arrivals: [null, null] }, estimated = { ...service(8 * 3600), estimated: [0] };
    for (const trip of [missing, estimated]) {
      expect(dailyWith(600_000, fixture(undefined, [trip])).result()).toMatchObject({ late5: null, measuredBuses: 0, unknownLatenessBuses: 1 });
    }
    const run = horizon(), at = east('08:10:00');
    run.poll(at - 46_000);
    run.poll(at, [point(at)], [point(at)]);
    run.poll(at + 30_000, [point(at + 30_000)], [point(at + 30_000)]);
    expect(run.result()).toMatchObject({ late5: null, worstDelayMs: null, unknownLatenessBuses: 1 });
    const conflict = horizon();
    conflict.poll(at - 30_000);
    conflict.poll(at, [point(at), point(at, date, TRIP, 'SYNTH_SECOND_BUS')], [point(at)]);
    expect(conflict.result()).toMatchObject({ busesSeen: null, late5: null, stopSamples: 0, coverage: { exclusions: 3 } });
    const predictions = horizon();
    predictions.poll(at - 30_000);
    const onlyPrediction = { ...batch(fixture(), at, [point(at)]), tripChanges: [{ predictions: [{ at, kind: 'arrival' }] }] };
    foldPoll(predictions.work, predictions.window, at, onlyPrediction, matchContext(fixture()));
    expect(predictions.result()).toMatchObject({ busesSeen: 1, measuredBuses: 0, late5: null });
  });

  it('2: requires exact pinned route, service date, stop index and original feed clock', () => {
    const ds = fixture(undefined, [service(8 * 3600), service(8 * 3600, 'outside-trip', 'outside')]);
    const at = east('08:10:00'), run = horizon(ds), p = point(at);
    run.poll(at - 30_000);
    run.poll(at, [p, point(at, '20260230'), point(at, date, TRIP, 'bad-route', 'not-the-route'),
      point(at, date, 'outside-trip', 'outside-bus', 'outside')], [p], {
      records: [...batch(ds, at, [p], [p]).records.map((row) => ({ ...(row as object), generatedAt: at - 1 }))],
    });
    expect(run.result()).toMatchObject({ busesSeen: 1, late5: null, measuredBuses: 0, coverage: { exclusions: 3 } });
  });

  it('3: half-open 23/25-hour days, distinct 1:30 AM instants, and overnight sample attribution', () => {
    expect(dayWindow('20270314')).toEqual({ start: Date.parse('2027-03-14T05:00:00Z'), end: Date.parse('2027-03-15T04:00:00Z') });
    expect(dayWindow('20271107')).toEqual({ start: Date.parse('2027-11-07T04:00:00Z'), end: Date.parse('2027-11-08T05:00:00Z') });
    const fall = horizon(fixture(), '20271107');
    for (const offset of ['-04:00', '-05:00']) {
      const at = Date.parse('2027-11-07T01:30:00' + offset);
      fall.poll(at, [point(at, '20271107', TRIP, 'SYNTH_BUS_AT_' + offset)]);
    }
    expect(fall.result()).toMatchObject({ busesSeen: 2, peak: 1 });
    const fri = '20261204', sat = '20261205';
    const ds = fixture(undefined, [service(23 * 3600 + 55 * 60), service(24 * 3600 + 30 * 60, 'overnight')]);
    const first = horizon(ds, fri), second = horizon(ds, sat);
    const midnight = east('00:00:00', '2026-12-05'), before = point(midnight - 1, fri), after = point(midnight, fri, 'overnight');
    first.poll(midnight, [before, after]);
    second.poll(midnight, [before, after]);
    expect(first.result().busesSeen).toBe(1);
    expect(second.result().busesSeen).toBe(1);
    const delayed = midnight + 5 * 60_000, delayedPoint = point(delayed, fri, TRIP, 'SYNTH_MIDNIGHT_BUS');
    second.poll(delayed - 30_000);
    second.poll(delayed, [delayedPoint], [delayedPoint]);
    const later = east('00:35:00', '2026-12-05'), p = point(later, fri, 'overnight');
    second.poll(later - 30_000);
    second.poll(later, [p], [p]);
    expect(second.result()).toMatchObject({ worstDelayMs: 600_000, stopSamples: 2,
      rush: [{ dayType: 'weekday', normal: { late5: 2, late10: 1 } }] });
  });

  it('3: a stopped trip carried across midnight never contributes a second arrival', () => {
    const ds = fixture(undefined, [service(23 * 3600 + 50 * 60)]);
    const early = horizon(ds), midnight = early.window.end;
    const before = point(midnight - 20_000);
    early.poll(midnight - 50_000);
    early.poll(midnight - 20_000, [before], [before]);
    const following = horizon(ds, '20261202', newWork(early.work.stops, true));
    following.poll(midnight - 20_000, [before], [before]);
    following.poll(midnight + 10_000, [point(midnight + 10_000)], [point(midnight + 10_000)]);
    expect(early.result().stopSamples).toBe(1);
    expect(following.result()).toMatchObject({ busesSeen: 1, stopSamples: 0, late5: null, coverage: { continuity: 'seeded' } });
  });

  it('3: carries every stop of a trip that could still report, and nothing older', () => {
    const { end } = dayWindow(date), stop = (at: number) => ({ bus: ':b', at, stop: 's', delay: 0, group: '165|0|weekday', rush: false });
    const key = (trip: string, i: number) => JSON.stringify([`${trip}@${date}`, i]);
    const stops = { [key('late', 1)]: stop(end - 2 * CARRY_MS), [key('late', 2)]: stop(end - CARRY_MS), [key('done', 1)]: stop(end - CARRY_MS - 1) };
    expect(Object.keys(carriedStops(stops, end))).toEqual([key('late', 1), key('late', 2)]);
  });

  it('3: a replay without carry reads back far enough that a bus stopped before midnight is not a new arrival (CodeRabbit on #380)', () => {
    const ds = fixture(undefined, [service(23 * 3600 + 50 * 60)]);
    const midnight = dayWindow('20261202').start, stoppedAt = midnight - 7 * 60_000, again = midnight + 60_000;
    expect(replayPreroll(false)).toBeLessThan(midnight - stoppedAt);
    expect(replayPreroll(true)).toBeGreaterThan(midnight - stoppedAt);
    const replay = (from: number) => {
      const run = horizon(ds, '20261202');
      for (let t = from; t <= again; t += 30_000) {
        const p = t === stoppedAt || t === again ? [point(t)] : [];
        run.poll(t, p, p);
      }
      return run.result();
    };
    // The old 5-minute lookback misses 23:53 and counts 00:01 as an 11-minute-late arrival on the wrong day.
    expect(replay(midnight - replayPreroll(false))).toMatchObject({ stopSamples: 1, late10: 1 });
    expect(replay(midnight - replayPreroll(true))).toMatchObject({ stopSamples: 0, late5: null, coverage: { continuity: 'uncertain' } });
  });

  it('3: assigns a fresh midnight-delayed receipt to the sample day and rejects a report older by 1 ms', () => {
    const ds = fixture(undefined, [service(23 * 3600 + 50 * 60)]), run = horizon(ds);
    const receipt = run.window.end + 119_999;
    const valid = point(receipt - 120_000), stale = point(receipt - 120_001, date, TRIP, 'SYNTH_SECOND_BUS');
    run.poll(receipt - 30_000);
    run.poll(receipt, [valid, stale], [valid, stale]);
    expect(run.result()).toMatchObject({ busesSeen: 1, measuredBuses: 1, worstDelayMs: 599_999, late5: 1, late10: 0 });
  });

  it('4: a stale bus last seen before midnight, reported in the lookahead poll, keeps the bus count unknown (CodeRabbit on #380)', () => {
    const run = horizon();
    const { start, end } = run.window;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000) {
      if (t === end + 90_000) run.poll(t, [{ ...point(end - 1), qualification: 'stale' }]);
      else run.poll(t);
    }
    expect(run.result()).toMatchObject({ busesSeen: null, coverage: { status: 'complete', gaps: 1, exclusions: 1 } });
  });

  it.each([[1, 'complete'], [4, 'complete'], [5, 'partial'], [9, 'partial']] as const)(
    '4: %s of 10 buses with an old GPS place for over two minutes leave the day %s, and none of them is counted', (stale, status) => {
      const run = horizon(), { start, end } = run.window, at = start + 60_000;
      for (let t = start - 30_000; t <= end + 120_000; t += 30_000) {
        const buses = Array.from({ length: 10 }, (_, i) => ({ ...point(t, date, TRIP, `SYNTH_BUS_${i}`), tripId: `outside-${i}`,
          tripInstanceId: `outside-${i}@${date}`, ...(i < stale ? { qualification: 'stale' } : {}) }));
        run.poll(t, t >= at && t < at + 4 * 30_000 ? buses : []);
      }
      expect(run.result()).toMatchObject({ busesSeen: null, coverage: { status, gaps: status === 'partial' ? 4 : 0, exclusions: 40 } });
    });

  it.each([[3, 'complete'], [4, 'partial']] as const)('4: %s missed answers in a row leave the day %s', (missed, status) => {
    const run = horizon(), { start, end } = run.window, at = start + 60 * 60_000;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000)
      run.poll(t, [], [], t >= at && t < at + missed * 30_000 ? { omissionReason: 'payload-limit' } : {});
    expect(run.result().coverage).toMatchObject({ status, gaps: missed });
  });

  it.each([[28, 'complete'], [29, 'partial']] as const)('4: %s single missed answers across the day leave it %s', (missed, status) => {
    const run = horizon(), { start, end } = run.window;
    let i = 0;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000, i++)
      run.poll(t, [], [], i % 50 === 10 && i / 50 < missed ? { omissionReason: 'payload-limit' } : {});
    expect(run.result().coverage).toMatchObject({ status, gaps: missed });
  });

  it.each([[14, 'complete'], [15, 'partial']] as const)('4: %s pairs of polls that were never made leave the day %s (Codex on #553)', (pairs, status) => {
    const run = horizon(), { start, end } = run.window;
    let i = 0;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000, i++)
      if (!((i % 50 === 10 || i % 50 === 11) && i / 50 < pairs)) run.poll(t);
    expect(run.result().coverage).toMatchObject({ status, gaps: pairs });
  });

  it('4: a failed poll just before midnight, with none read before it, leaves a full day complete (Codex on #553)', () => {
    const run = horizon(), { start, end } = run.window;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000) run.poll(t, [], [], t < start ? { omissionReason: 'payload-limit' } : {});
    expect(run.result().coverage).toMatchObject({ status: 'complete', gaps: 1 });
  });

  it.each([[true, 'partial'], [false, 'complete']] as const)('4: a day read partly before gaps were timed keeps the strict rule for that part (a gap in it: %s)', (gap, status) => {
    const run = horizon(), { start, end } = run.window, at = start + 60 * 60_000;
    for (let t = start - 30_000; t <= end + 120_000; t += 30_000) {
      run.poll(t, [], [], gap && t === at ? { omissionReason: 'payload-limit' } : {});
      if (t === at) { delete run.work.lastGood; delete run.work.holes; delete run.work.missedMs; }
    }
    expect(run.result().coverage).toMatchObject({ status, gaps: Number(gap) });
  });

  it.each(['empty', 'gap', 'no-first', 'no-last', 'stale-feed', 'stale-census', 'missing-census', 'interrupted', 'predictions', 'payload'] as const)(
    '4: distinguishes healthy empty coverage from %s', (kind) => {
      const run = horizon();
      const { start, end } = run.window;
      const at = start + 60_000;
      const quality = batch(fixture(), at).quality;
      for (let t = start - 30_000; t <= end + 120_000; t += 30_000) {
        if ((kind === 'no-first' && t < start + 90_000) || (kind === 'no-last' && t >= end - 60_000)) continue;
        if (t < at || t >= at + 4 * 30_000) { run.poll(t); continue; }
        if (kind === 'gap') continue;
        else if (kind === 'stale-feed') run.poll(t, [], [], { quality: { ...quality, generatedAt: t - 120_001 } });
        else if (kind === 'stale-census') run.poll(t, [{ ...point(t), qualification: 'stale' }]);
        else if (kind === 'missing-census') run.poll(t, [], [], { quality: { ...quality, censusAvailable: false } });
        else if (kind === 'interrupted') run.poll(t, [], [], { quality: { ...quality, collectorInterruptions: {} } });
        else if (kind === 'predictions') run.poll(t, [point(t)], [], { omissionReason: 'predictions-payload-limit' });
        else if (kind === 'payload') run.poll(t, [], [], { omissionReason: 'payload-limit' });
        else run.poll(t);
      }
      const result = run.result();
      // An interruption note arrives with a good answer; the time it cost shows up as missing polls.
      const complete = kind === 'empty' || kind === 'predictions' || kind === 'interrupted';
      expect(result.coverage).toMatchObject({ status: complete ? 'complete' : 'partial', gaps: kind === 'interrupted' ? 4 : complete ? 0 : expect.any(Number) });
      expect(result.busesSeen).toBe(kind === 'predictions' ? 1 : complete ? 0 : null);
      expect(result.late5).toBe(null);
    });

  it('4: no data is unknown, rush bounds are half-open, and denominators are separate', () => {
    const noData = horizon().result();
    expect(noData).toMatchObject({ busesSeen: null, peak: null, late5: null, coverage: { status: 'missing' } });
    expect(updateSummary(undefined, noData, undefined, east('00:00:00'), { peak: null, worstDelayMs: null }).running)
      .toMatchObject({ busDays: null, late5BusDays: null, late10BusDays: null, missingDays: 1 });
    for (const [time, rush] of [['05:59:59', false], ['06:00:00', true], ['09:59:59', true], ['10:00:00', false],
      ['15:59:59', false], ['16:00:00', true], ['19:59:59', true], ['20:00:00', false]] as const)
      expect(isRush(east(time), date, 'weekday')).toBe(rush);
    expect(isRush(east('06:00:00', '2026-12-25'), '20261225', 'holiday')).toBe(false);
    const ds = fixture(undefined, [service(8 * 3600), service(12 * 3600, 'other')]), run = horizon(ds);
    const morning = east('08:10:00'), noon = east('12:05:00');
    const points = new Map([[morning, point(morning)], [noon, point(noon, date, 'other')]]);
    for (let t = run.window.start - 30_000; t <= run.window.end + 120_000; t += 30_000) {
      const p = points.get(t);
      run.poll(t, p ? [p] : [], p ? [p] : []);
    }
    expect(run.result()).toMatchObject({ measuredBuses: 1, late5: 1, late10: 1,
      rush: [{ comparison: 'ready', rush: { measuredBuses: 1 }, normal: { measuredBuses: 1 },
        rushLate5Rate: 1, normalLate5Rate: 1, rushLate10Rate: 1, normalLate10Rate: 0 }] });
    expect(dailyWith(600_000).result().rush[0]).toMatchObject({ comparison: 'incomplete', normalLate5Rate: null });
    const missing: TroubleWork = { ...run.work, stops: Object.fromEntries(Object.entries(run.work.stops).filter(([, s]) => s.rush)) };
    expect(finishDay(missing, date, run.window).rush[0]).toMatchObject({ comparison: 'insufficient', normalLate5Rate: null });
    const holiday = horizon(ds, '20261225'), at = east('08:10:00', '2026-12-25'), p = point(at, '20261225');
    holiday.poll(at - 30_000); holiday.poll(at, [p], [p]);
    expect(holiday.result().rush[0]).toMatchObject({ dayType: 'holiday', rush: { measuredBuses: 0 }, normal: { measuredBuses: 1 } });
  });
});

describe('Transit Trouble on a day NJ Transit named the wrong trips', () => {
  it.each([['ORADELL-1-WeekDay', 0, null], ['WESTWOOD-1-WeekDay', 1, 1]] as const)('sees the bus on %s and measures %i of its lateness', (serviceId, measuredBuses, late5) => {
    const ds = fixture();
    ds.calendars[serviceId] = ds.calendars.calendar!;
    for (const trip of ds.trips) trip.serviceId = serviceId;
    const run = horizon(ds, '20261225'), at = east('08:10:00', '2026-12-25'), p = point(at, '20261225');
    run.poll(at - 30_000); run.poll(at, [p], [p]);
    expect(run.result()).toMatchObject({ busesSeen: 1, measuredBuses, late5 });
  });

  it.each([['20261225', true], ['20261224', false]] as const)('Stats labels a fully saved %s incomplete: %s', (d, partial) => {
    const day = horizon(fixture(), d).result();
    day.coverage = { ...day.coverage, status: 'complete' };
    const sql = { exec: () => ({ toArray: () => [{ body: JSON.stringify(day) }] }) };
    const iso = `2026-12-${d.slice(6)}`;
    expect(yesterday({ sql } as unknown as Parameters<typeof yesterday>[0], iso)).toMatchObject({ date: iso, partial });
  });
});

describe('Transit Trouble counts each trip once in the route groups', () => {
  const at = (time: string) => east(time);
  /** One bus stops at the given stop of each trip, at the given time. */
  function day(trips: ReturnType<typeof service>[], stops: [trip: string, index: number, time: string, bus?: string][]) {
    const ds = fixture(undefined, trips), run = horizon(ds);
    for (const [trip, index, time, bus] of stops) {
      const t = at(time), p = point(t, date, trip, bus), saved = batch(ds, t, [p], [p]);
      const record = saved.records[0] as { observation: Record<string, unknown> };
      record.observation.stopCall = { status: 'stopped_at', stopId: ds.patterns[0]!.stopIds[index], stopIndex: index };
      run.poll(t - 30_000);
      foldPoll(run.work, run.window, t, saved, matchContext(ds));
    }
    return run.result();
  }

  it('one late trip does not make the bus\'s other trips late', () => {
    const report = day([service(12 * 3600, 'a'), service(13 * 3600, 'b'), service(14 * 3600, 'c')],
      [['a', 0, '12:00:00'], ['b', 0, '13:11:00'], ['c', 0, '14:01:00']]);
    expect(report).toMatchObject({ measuredBuses: 1, late5: 1, late10: 1, stopSamples: 3 });
    expect(report.rush).toHaveLength(1);
    expect(report.rush[0]!.normal).toEqual({ measuredBuses: 3, late5: 1, late10: 1, worstDelayMs: 660_000 });
  });

  it('a trip with several late stops is one late trip, by its most delayed stop', () => {
    const report = day([service(12 * 3600, 'a')], [['a', 0, '12:06:00'], ['a', 1, '12:27:00']]);
    expect(report.rush[0]!.normal).toEqual({ measuredBuses: 1, late5: 1, late10: 1, worstDelayMs: 720_000 });
    const recovered = day([service(12 * 3600, 'a')], [['a', 0, '12:12:00'], ['a', 1, '12:16:00']]);
    expect(recovered.rush[0]!.normal).toEqual({ measuredBuses: 1, late5: 1, late10: 1, worstDelayMs: 720_000 });
  });

  it('a trip that runs past the end of rush hour counts once, where it started, whichever stop was saved first', () => {
    // Due at 9:50 (rush) and 10:05 (other hours).
    const trip = service(9 * 3600 + 50 * 60, 'a');
    const { rush: [group] } = day([trip], [['a', 0, '09:50:00'], ['a', 1, '10:12:00']]);
    expect(group!.rush).toEqual({ measuredBuses: 1, late5: 1, late10: 0, worstDelayMs: 420_000 });
    expect(group!.normal.measuredBuses).toBe(0);
    const ds = fixture(undefined, [trip]), run = horizon(ds);
    const saved = (delay: number, rush: boolean) => ({ bus: 'v', at: at('10:00:00'), stop: STOP, delay, group: '165|0|weekday', rush });
    const work = { ...run.work, stops: { [JSON.stringify(['a@' + date, 1])]: saved(420_000, false), [JSON.stringify(['a@' + date, 0])]: saved(0, true) } };
    expect(finishDay(work, date, run.window).rush[0]).toMatchObject({ rush: { measuredBuses: 1, late5: 1 }, normal: { measuredBuses: 0 } });
  });

  it('two buses that share one trip are still one trip', () => {
    const report = day([service(12 * 3600, 'a')], [['a', 0, '12:00:00'], ['a', 1, '12:21:00', 'SYNTH_SECOND_BUS']]);
    expect(report).toMatchObject({ measuredBuses: 2, late5: 1 });
    expect(report.rush[0]!.normal).toEqual({ measuredBuses: 1, late5: 1, late10: 0, worstDelayMs: 360_000 });
  });
});

describe('Transit Trouble GPS stop samples', () => {
  const interval = 30_000;
  const start = east('08:00:00');
  const stopKey = (index: number) => JSON.stringify([TRIP + '@' + date, index]);
  function replay(ds = gpsFixture(), work = newWork()) {
    const window = dayWindow(date), context = matchContext(ds);
    return {
      work,
      poll: (row: TroubleBatch) => foldPoll(work, window, row.receivedAt, row, context),
      miss: (at: number) => foldPoll(work, window, at),
      result: () => finishDay(work, date, window),
    };
  }
  const runPolls = (ds: ReturnType<typeof gpsFixture>, offset: number) => [
    batch(ds, start + offset - interval),
    ...Array.from({ length: 9 }, (_, i) => gpsBatch(ds, start + offset + i * interval, i / 2)),
  ];

  it('counts a run six minutes late on a five-stop line', () => {
    const ds = gpsFixture(), run = replay(ds);
    runPolls(ds, 360_000).forEach(run.poll);
    const report = run.result();
    expect(report).toMatchObject({ measuredBuses: 1, late5: 1, late10: 0 });
    expect(report.stopSamples).toBeGreaterThan(0);
    expect(Math.abs(report.worstDelayMs! - 360_000)).toBeLessThanOrEqual(interval);
  });

  it('counts the same run on time', () => {
    const ds = gpsFixture(), run = replay(ds);
    runPolls(ds, 0).forEach(run.poll);
    expect(run.result()).toMatchObject({ measuredBuses: 1, late5: 0, late10: 0, worstDelayMs: null });
  });

  it('refuses an impossible jump and keeps the last accepted fix', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 0.5));
    run.poll(gpsBatch(ds, start + interval, 3.5));
    expect(run.result().stopSamples).toBe(0);
    expect(Object.values(run.work.gps)[0]).toEqual([[start, expect.any(Number), -1, start + interval, expect.any(Number)], false, start + interval]);
  });

  it('measures a six-minute-late interpolated pass from fixes 30 seconds apart', () => {
    const ds = gpsFixture(), run = replay(ds), at = start + 7 * 60_000;
    run.poll(gpsBatch(ds, at - 15_000, 0.6));
    run.poll(gpsBatch(ds, at + 15_000, 1.4));
    expect(run.work.stops[stopKey(1)]).toMatchObject({ at, delay: 360_000 });
    expect(run.result()).toMatchObject({ stopSamples: 1, measuredBuses: 1, late5: 1, late10: 0 });
  });

  it('takes the 20 seconds the stamp runs ahead of the place out of a pass from the Jan 3, 2027 service day (Jeff, Jan 2, 2027: "Yes, fix those too")', () => {
    const late = (day: string) => {
      const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`, at = east('08:07:00', iso), ds = gpsFixture(), work = newWork(), window = dayWindow(day), context = matchContext(ds);
      // The helper's batches are for Dec 1: the same two reports for this day's trip.
      const on = (row: TroubleBatch) => JSON.parse(JSON.stringify(row).replaceAll(date, day)) as TroubleBatch;
      for (const row of [gpsBatch(ds, at - 15_000, 0.6), gpsBatch(ds, at + 15_000, 1.4)]) foldPoll(work, window, row.receivedAt, on(row), context);
      const stop = work.stops[JSON.stringify([TRIP + '@' + day, 1])]!, carry = Object.values(work.gps)[0]![0];
      return { at: stop.at - at, delay: stop.delay, carry: carry[0] - at, report: finishDay(work, day, window) };
    };
    const eve = late('20270102'), after = late('20270103');
    expect(eve).toMatchObject({ at: 0, delay: 360_000, carry: 15_000, report: { stopSamples: 1, measuredBuses: 1, late5: 1 } });
    // Its own reports keep the feed's times; only the pass moves.
    expect(after).toMatchObject({ at: -20_000, delay: 340_000, carry: 15_000, report: { stopSamples: 1, measuredBuses: 1, late5: 1 } });
  });

  it('counts a bus 5 minutes 10 seconds late by its stamps as under 5 minutes late from that day on', () => {
    const late5 = (day: string) => {
      const iso = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`, at = east('08:06:10', iso), ds = gpsFixture(), work = newWork(), window = dayWindow(day), context = matchContext(ds);
      const on = (row: TroubleBatch) => JSON.parse(JSON.stringify(row).replaceAll(date, day)) as TroubleBatch;
      for (const row of [gpsBatch(ds, at - 15_000, 0.6), gpsBatch(ds, at + 15_000, 1.4)]) foldPoll(work, window, row.receivedAt, on(row), context);
      return finishDay(work, day, window).late5;
    };
    expect([late5('20270102'), late5('20270103')]).toEqual([1, 0]);
  });

  it('counts a pass taken back before midnight, and its bus, on the day that is ending (CodeRabbit, #755)', () => {
    const lastMinutes = (day: string) => {
      const window = dayWindow(day), ds = gpsFixture(), work = newWork();
      // A run whose second stop is due three minutes before midnight, and a bus first heard two seconds after it.
      ds.trips[0]!.times = ds.trips[0]!.times.map((_, i) => 86_400 - 240 + i * 60); ds.trips[0]!.arrivals = [...ds.trips[0]!.times];
      const context = matchContext(ds), on = (row: TroubleBatch) => JSON.parse(JSON.stringify(row).replaceAll(date, day)) as TroubleBatch;
      for (const row of [gpsBatch(ds, window.end + 2_000, 0.6), gpsBatch(ds, window.end + 32_000, 1.4)]) foldPoll(work, window, row.receivedAt, on(row), context);
      const { busesSeen, measuredBuses, stopSamples } = finishDay(work, day, window);
      return { seen: Object.keys(work.buses).length, busesSeen, measuredBuses, stopSamples };
    };
    // Its stamps put the pass 17 seconds after midnight: not this day's. Taken back 20 seconds, it is, and so is the bus.
    expect(lastMinutes('20270102')).toMatchObject({ seen: 0, measuredBuses: 0, stopSamples: 0 });
    expect(lastMinutes('20270103')).toMatchObject({ seen: 1, measuredBuses: 1, stopSamples: 1 });
  });

  it('a repeat of a fix NJ Transit stamped ahead of our clock does not shrink the next bracket (Neon, #519)', () => {
    const ds = gpsFixture(), run = replay(ds), at = start + 7 * 60_000;
    // The fix is first moved back to receipt time, then repeats at its own time: the real gap to the next fix is 60 s.
    run.poll(gpsBatch(ds, at, 0.6, at + 20_000));
    run.poll(gpsBatch(ds, at + interval, 0.6, at + 20_000));
    expect(Object.values(run.work.gps)[0]).toEqual([[at, expect.any(Number), -1], true, at + 20_000]);
    run.poll(gpsBatch(ds, at + 2 * interval, 1.4, at + 2 * interval + 20_000));
    expect(run.work.stops[stopKey(1)]).toMatchObject({ gps: true, delay: null });
    expect(run.result()).toMatchObject({ stopSamples: 0, measuredBuses: 0 });
    // The next fix 30 s later brackets its pass exactly and measures again.
    run.poll(gpsBatch(ds, at + 3 * interval, 2.2, at + 3 * interval + 20_000));
    expect(run.work.stops[stopKey(2)]?.delay).toEqual(expect.any(Number));
    expect(run.result()).toMatchObject({ stopSamples: 1, measuredBuses: 1 });
  });

  it('counts the run, not the wait at the last stop before it (Dec 26, 2026)', () => {
    const ds = gpsFixture(), run = replay(ds), early = start - 60 * 60_000;
    for (let i = 0; i < 4; i++) run.poll(gpsBatch(ds, early + i * interval, 4));
    expect(run.work.stops).toEqual({});
    expect(run.work.gps).toEqual({});
    runPolls(ds, 360_000).forEach(run.poll);
    expect(run.result()).toMatchObject({ measuredBuses: 1, late5: 1, late10: 0 });
    expect(run.work.stops[stopKey(4)]?.at).toBeGreaterThan(start);
  });

  it('counts a cold-start at-stop fix as a stop pass with no measured delay', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(batch(ds, start));
    run.poll(gpsBatch(ds, start + interval, 1));
    expect(run.work.stops[stopKey(1)]).toMatchObject({ delay: null });
    expect(run.result()).toMatchObject({ stopSamples: 0, measuredBuses: 0, unknownLatenessBuses: 1 });
  });

  it.each([interval, MAX_POLL_GAP + 1, 181_000])('samples the last stop after a %i ms fix interval', (gap) => {
    const ds = gpsFixture(), run = replay(ds);
    const at = start + 10 * 60_000;
    run.poll(gpsBatch(ds, at - gap, 3.5));
    if (gap > interval) run.poll(batch(ds, at - interval));
    run.poll(gpsBatch(ds, at, 4));
    expect(run.work.stops[stopKey(4)]).toMatchObject({ at, delay: gap <= MAX_POLL_GAP ? 360_000 : null });
  });

  it('does not sample the terminal when the trip ends without an at-stop fix', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 3.2));
    run.poll(gpsBatch(ds, start + interval, 3.8));
    expect(run.work.stops[stopKey(4)]).toBeUndefined();
  });

  it('does not measure passes after a missing poll and a healthy poll without the bus', () => {
    const ds = gpsFixture(7), run = replay(ds), from = start + 10 * 60_000;
    run.poll(gpsBatch(ds, from, 3));
    run.miss(from + MAX_POLL_GAP);
    run.poll(batch(ds, from + 2 * MAX_POLL_GAP));
    run.poll(gpsBatch(ds, from + 3 * MAX_POLL_GAP, 6));
    for (const index of [4, 5, 6]) expect(run.work.stops[stopKey(index)]).toMatchObject({ delay: null });
  });

  it('does not measure passes after the GPS time stalls for 2 minutes 50 seconds', () => {
    const ds = gpsFixture(7), run = replay(ds), from = start + 10 * 60_000;
    run.poll(gpsBatch(ds, from, 3));
    for (let t = from + interval; t < from + 170_000; t += interval) run.poll(gpsBatch(ds, t, 3, from));
    expect(Object.values(run.work.gps)[0]?.[0][0]).toBe(from);
    run.poll(gpsBatch(ds, from + 170_000, 6));
    for (const index of [4, 5, 6]) expect(run.work.stops[stopKey(index)]).toMatchObject({ delay: null });
  });

  it('keeps separate GPS carries for two buses and flags a later shared stop as a conflict', () => {
    const ds = gpsFixture(7), run = replay(ds), other = 'SYNTH_SECOND_BUS';
    run.poll(gpsBatch(ds, start, 2));
    run.poll(gpsBatch(ds, start + interval, 5, start + interval, undefined, other));
    expect(run.work.stops[stopKey(3)]).toBeUndefined();
    expect(run.work.stops[stopKey(4)]).toBeUndefined();
    expect(Object.values(run.work.gps).map(([carry]) => carry[0])).toEqual([start, start + interval]);
    run.poll(gpsBatch(ds, start + interval + MAX_POLL_GAP, 3));
    run.poll(gpsBatch(ds, start + interval + 2 * MAX_POLL_GAP, 4));
    run.poll(gpsBatch(ds, start + interval + 3 * MAX_POLL_GAP, 5));
    expect(run.work.stops[stopKey(5)]).toMatchObject({ conflict: true });
    expect(run.work.uncertain).toEqual({ [':' + VEHICLE]: true, [':' + other]: true });
  });

  it('resumes a JSON checkpoint and replays one poll without changing carry or the day report', () => {
    const ds = gpsFixture(), run = replay(ds), polls = runPolls(ds, 360_000), split = 4;
    polls.slice(0, split).forEach(run.poll);
    const checkpoint = JSON.stringify(run.work), restored = replay(ds, JSON.parse(checkpoint));
    restored.poll(polls[split - 1]!);
    expect(JSON.stringify(restored.work)).toBe(checkpoint);
    polls.slice(split).forEach(run.poll);
    polls.slice(split).forEach(restored.poll);
    expect(restored.result()).toEqual(run.result());
    expect(restored.work.gps).toEqual(run.work.gps);
    const complete = JSON.stringify(restored.work);
    polls.forEach(restored.poll);
    expect(JSON.stringify(restored.work)).toBe(complete);
  });

  it('does not advance carry when the same agency fix appears in a later poll', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 0.5));
    run.poll(gpsBatch(ds, start + interval, 1));
    const before = JSON.stringify([run.work.gps, run.work.stops]);
    run.poll(gpsBatch(ds, start + 2 * interval, 1, start + interval));
    expect(JSON.stringify([run.work.gps, run.work.stops])).toBe(before);
  });

  it('starts fresh when the stop sequence changes and drops carry after 30 minutes', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 0.5));
    const changed = gpsFixture();
    changed.stops[1]!.id = changed.patterns[0]!.stopIds[1] = 'new-synthetic-stop';
    const next = replay(changed, run.work);
    next.poll(gpsBatch(changed, start + interval, 1.5));
    expect(Object.keys(next.work.gps!)).toHaveLength(2);
    expect(next.result().stopSamples).toBe(0);
    next.poll(batch(changed, start + interval + 30 * 60_000 + 1));
    expect(Object.keys(next.work.gps!)).toHaveLength(0);
  });

  it('keeps only the 2,000 newest GPS trip carries in a checkpoint', () => {
    const ds = gpsFixture(), run = replay();
    run.work.gps = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [
      `synthetic-previous-trip-${i}`, [[start - 2_000 + i, 0, -1], true],
    ]));
    run.poll(gpsBatch(ds, start, 0.5));
    expect(Object.keys(run.work.gps)).toHaveLength(2_000);
    expect(run.work.gps['synthetic-previous-trip-0']).toBeUndefined();
    expect(Object.values(run.work.gps)[0]?.[0][0]).toBe(start);
  });

  it('does not measure a stop with a schedule-estimated arrival or conflicting bus claims', () => {
    const ds = gpsFixture(), at = start + 7 * 60_000;
    ds.trips[0]!.estimated = [1];
    const estimated = replay(ds);
    estimated.poll(gpsBatch(ds, at - interval, 0.5));
    estimated.poll(gpsBatch(ds, at, 1));
    expect(estimated.work.stops[stopKey(1)]).toMatchObject({ delay: null });

    const conflicted = replay(ds), row = gpsBatch(ds, at, 1);
    conflicted.poll(gpsBatch(ds, at - interval, 0.5));
    row.census!.push(point(at, date, TRIP, 'SYNTH_SECOND_BUS'));
    conflicted.poll(row);
    expect(conflicted.work.stops[stopKey(1)]).toBeUndefined();
    expect(Object.values(conflicted.work.gps)[0]?.[0][0]).toBe(at - interval);
  });

  it('does not sample a bus waiting ten minutes at stop 0 and leaving on time', () => {
    const ds = gpsFixture(), run = replay(ds);
    for (let i = 20; i >= 1; i--) run.poll(gpsBatch(ds, start - i * interval, 0));
    runPolls(ds, 0).slice(1).forEach(run.poll);
    expect(run.work.stops[stopKey(0)]).toBeUndefined();
    expect(run.result()).toMatchObject({ stopSamples: 4, measuredBuses: 1, late5: 0, worstDelayMs: null });
  });

  it('keeps the official stop sample over GPS regardless of which arrives first', () => {
    for (const officialFirst of [true, false]) {
      const ds = gpsFixture(), run = replay(ds), at = start + 7 * 60_000;
      run.poll(gpsBatch(ds, at - interval, 0.6));
      run.poll(gpsBatch(ds, at, 1.4, at, officialFirst ? 1 : undefined));
      if (!officialFirst) expect(run.work.stops[stopKey(1)]).toMatchObject({ at: at - 15_000, gps: true });
      run.poll(gpsBatch(ds, at + interval, 1.4, at + interval, officialFirst ? undefined : 1));
      expect(run.work.stops[stopKey(1)]).toMatchObject({ at: officialFirst ? at : at + interval });
      expect(run.work.stops[stopKey(1)]?.gps).toBeUndefined();
      expect(run.result()).toMatchObject({ measuredBuses: 1, late5: 1, stopSamples: 1 });
    }
  });

  it('an official call after midnight does not move a GPS arrival the day before already counted (CodeRabbit, #519)', () => {
    const ds = gpsFixture(), context = matchContext(ds), at = start + 7 * 60_000, midnight = at - 5_000;
    const whole = dayWindow(date), before = { start: whole.start, end: midnight }, after = { start: midnight, end: whole.end };
    const first = newWork();
    for (const row of [gpsBatch(ds, at - interval, 0.6), gpsBatch(ds, at, 1.4)]) foldPoll(first, before, row.receivedAt, row, context);
    expect(first.stops[stopKey(1)]).toMatchObject({ at: at - 15_000, gps: true });
    expect(finishDay(first, date, before).stopSamples).toBe(1);
    const next = newWork(first.stops, true);
    for (const row of [gpsBatch(ds, at, 1.4), gpsBatch(ds, at + interval, 1.4, at + interval, 1)]) foldPoll(next, after, row.receivedAt, row, context);
    expect(next.stops[stopKey(1)]).toMatchObject({ at: at - 15_000, gps: true });
    expect(finishDay(next, date, after).stopSamples).toBe(0);
  });

  it('joins on agency time and uses observed time when the archive clamps a fix to its receipt', () => {
    const ds = gpsFixture(), run = replay(ds), at = start + 7 * 60_000;
    run.poll(gpsBatch(ds, at - interval, 0.5, at - 15_000));
    run.poll(gpsBatch(ds, at, 1, at + 15_000));
    expect(run.work.stops[stopKey(1)]).toMatchObject({ at, delay: 360_000 });
  });

  it('counts an excluded stale GPS bus only once', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 1, start - 121_000));
    expect(run.result().coverage.exclusions).toBe(1);
  });

  it('counts a matched GPS record that fails record-level validation once', () => {
    const ds = gpsFixture(), run = replay(ds), row = gpsBatch(ds, start, 1);
    row.records = [{ ...(row.records[0] as object), receivedAt: start - 1 }];
    run.poll(row);
    expect(run.result()).toMatchObject({ busesSeen: 1, stopSamples: 0, coverage: { exclusions: 1 } });
  });

  it('keeps only the interpolated pass before Eastern midnight', () => {
    const ds = gpsFixture(), run = replay(ds), midnight = dayWindow(date).end;
    const next = dayWindow('20261202'), nextWork = newWork(), context = matchContext(ds);
    for (const row of [gpsBatch(ds, midnight - 20_000, 0.8), gpsBatch(ds, midnight + 25_000, 2.2)]) {
      run.poll(row);
      foldPoll(nextWork, next, row.receivedAt, row, context);
    }
    expect(run.work.stops[stopKey(1)]?.at).toBeLessThan(midnight);
    expect(run.work.stops[stopKey(2)]).toBeUndefined();
    expect(nextWork.stops[stopKey(2)]?.at).toBeGreaterThanOrEqual(midnight);
    expect(run.result()).toMatchObject({ stopSamples: 1, measuredBuses: 1 });
    expect(finishDay(nextWork, '20261202', next).stopSamples).toBe(1);
  });

  // Jan 1, 2027: the 11:40 PM bus was one run checked on each of two days, though "each trip counts once".
  it('counts a trip that runs past midnight once, on the day it left', () => {
    const ds = gpsFixture(), run = replay(ds), midnight = dayWindow(date).end, context = matchContext(ds);
    const rows = [gpsBatch(ds, midnight - 20_000, 0.8), gpsBatch(ds, midnight + 25_000, 2.2)];
    for (const row of rows) run.poll(row);
    const next = dayWindow('20261202'), nextWork = newWork(carriedStops(run.work.stops, midnight), true);
    for (const row of rows) foldPoll(nextWork, next, row.receivedAt, row, context);
    const trips = (day: ReturnType<typeof finishDay>) => day.rush.reduce((n, g) => n + g.rush.measuredBuses + g.normal.measuredBuses, 0);
    expect(trips(run.result())).toBe(1);
    const after = finishDay(nextWork, '20261202', next);
    expect(after).toMatchObject({ stopSamples: 1, measuredBuses: 1 });
    expect(trips(after)).toBe(0);
  });

  it('does not measure a stop after two agreeing refused fixes reset the position', () => {
    const ds = gpsFixture(), run = replay(ds);
    run.poll(gpsBatch(ds, start, 0.2));
    run.poll(gpsBatch(ds, start + interval, 3));
    run.poll(gpsBatch(ds, start + 2 * interval, 3));
    expect(run.work.stops[stopKey(3)]).toBeUndefined();
    expect(Object.values(run.work.gps)[0]).toEqual([[start + 2 * interval, 3, -1], false, start + 2 * interval]);
    run.poll(gpsBatch(ds, start + 3 * interval, 3));
    expect(run.work.stops[stopKey(3)]).toMatchObject({ delay: null });
  });

  it('does not measure a stop after a backward fix resets the position following a long gap', () => {
    const ds = gpsFixture(), run = replay(ds), reset = start + 181_000;
    run.poll(gpsBatch(ds, start, 3.5));
    run.poll(gpsBatch(ds, reset, 2));
    expect(run.work.stops[stopKey(2)]).toBeUndefined();
    expect(Object.values(run.work.gps)[0]).toEqual([[reset, 2, -1], false, reset]);
    run.poll(gpsBatch(ds, reset + interval, 2));
    expect(run.work.stops[stopKey(2)]).toMatchObject({ delay: null });
  });

  it('measures a short GPS bracket from a paced interrupted poll to a healthy poll', () => {
    const ds = gpsFixture(), run = replay(ds), interrupted = gpsBatch(ds, start, 0.6);
    interrupted.quality.collectorInterruptions = 1;
    run.poll(interrupted);
    run.poll(gpsBatch(ds, start + interval, 1.4));
    expect(run.work.stops[stopKey(1)]).toMatchObject({ at: start + 15_000, delay: -45_000 });
    expect(run.result().measuredBuses).toBe(1);
  });

  it('keeps complete coverage when predictions are omitted from every poll', () => {
    const run = horizon();
    for (let t = run.window.start - interval; t <= run.window.end + 120_000; t += interval)
      run.poll(t, [], [], { omissionReason: 'predictions-payload-limit' });
    const { coverage } = run.result();
    expect(coverage).toMatchObject({ status: 'complete', gaps: 0, polls: 2880, predictionOmissions: 2880 });
  });

  it('counts a payload-limit omission as a gap', () => {
    const run = horizon(), at = start;
    run.poll(at - interval);
    const before = run.work.gaps;
    run.poll(at, [], [], { omissionReason: 'payload-limit' });
    expect(run.work.gaps).toBe(before + 1);
    expect(run.result().coverage.predictionOmissions).toBe(0);
  });
});
