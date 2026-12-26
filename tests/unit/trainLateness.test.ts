import bindings from 'gtfs-realtime-bindings';
import { describe, expect, it } from 'vitest';
import {
  addTrainDays, createTrainLatenessState, finishTrainDay, foldTrainUpdates, parseTrainLatenessState,
  sortTrainUpdateFiles, trainLatenessWindow, type TrainLatenessState, type TrainStop, type TrainUpdate, type TrainUpdateFeed,
} from '../../src/domain/trainLateness';
import { decodeTrainLatenessFeed } from '../../worker/train-lateness-feed';

const DATE = '20261223';
const START = Date.parse('2026-12-23T09:00:00Z') / 1000;
const END = START + 24 * 3600;
const stop = (stopId: string, scheduledTime: number, delay = 60): TrainStop =>
  ({ stopId, scheduledTime, time: scheduledTime + delay, delay, skipped: false });
const train = (trainNumber: string, stops: TrainStop[], change: Partial<TrainUpdate> = {}): TrainUpdate =>
  ({ trainNumber, startDate: DATE, route: '10', canceled: false, stops, ...change });
const feed = (timestamp: number, trains: TrainUpdate[] = [], saved = timestamp): TrainUpdateFeed =>
  ({ header: { timestamp }, savedAt: saved * 1000, trains });
const day = (...feeds: TrainUpdateFeed[]) => feeds.reduce(foldTrainUpdates, createTrainLatenessState(DATE));
const row = (state: TrainLatenessState, line = 'NEC') => finishTrainDay(state).rows.find(r => r.line === line)!;
const totals = (state: TrainLatenessState) => addTrainDays([row(state)]);
const counts = (state: TrainLatenessState) => {
  const { measured, notMeasured, cutShort, canceled } = row(state);
  return [measured, notMeasured, cutShort, canceled];
};
const arrived = stop('Z', START + 60);
const tick = START + 300;

describe('train lateness counting', () => {
  it('rule 1 keeps the service date overnight, ignores other dates and sorts stops by scheduled time', () => {
    const midnight = START + 21 * 3600;
    const state = day(feed(START - 1, [train('before-window', [arrived])]), feed(midnight, [
      train('T1', [stop('Z', midnight - 100, 96), stop('A', midnight - 360, 0)]),
      train('T1', [stop('Z', midnight - 100, 0)], { startDate: '20261224', canceled: true }),
    ]));
    expect(counts(state)).toEqual([1, 0, 0, 0]);
    expect(totals(state).median).toBe(1);
  });

  it('rule 1 reads a running train past 4 AM and stops after none are left', () => {
    const tail = stop('Z', END + 90);
    const state = day(feed(END, [train('T1', [tail])]), feed(END + 160, [train('T1', [tail])]),
      feed(END + 161, [train('T1', [tail], { canceled: true })]));
    expect(counts(state)).toEqual([1, 0, 0, 0]);
  });

  it('rule 1 accepts 6 AM and never reads a save after 6 AM', () => {
    const cutoff = END + 7200;
    const tail = stop('Z', cutoff - 60);
    const running = feed(END, [train('T1', [tail])]);
    expect(counts(day(running, feed(cutoff, [train('T1', [tail])])))).toEqual([1, 0, 0, 0]);
    expect(counts(day(running, feed(cutoff, [train('T1', [tail])], cutoff + 1)))).toEqual([0, 1, 0, 0]);
  });

  it('rule 1 stops the extension after a fresh answer drops the still-running train', () => {
    const tail = stop('Z', END + 90);
    const state = day(feed(END - 1, [train('T1', [tail])]), feed(END + 30),
      feed(END + 160, [train('T1', [tail])]));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
  });

  it('rule 1 takes the later-listed stop as the last one when two share a scheduled time', () => {
    const answer = feed(tick, [train('T1', [stop('Y', START + 60), stop('Z', START + 60, 600)])]);
    expect(counts(day(answer))).toEqual([0, 1, 0, 0]);
    expect(counts(day(answer, { ...answer, header: { timestamp: tick + 1 } }))).toEqual([0, 1, 0, 0]);
  });

  it('rule 2 drops an arrival when the newest time moves back into the future', () => {
    const first = day(feed(tick, [train('T1', [arrived])]));
    const revised = foldTrainUpdates(first, feed(tick + 1, [train('T1', [stop('Z', START + 60, 600)])]));
    expect(counts(first)).toEqual([1, 0, 0, 0]);
    expect(counts(revised)).toEqual([0, 1, 0, 0]);
    expect(counts(foldTrainUpdates(revised, feed(START + 660, [train('T1', [stop('Z', START + 60, 600)])]))))
      .toEqual([1, 0, 0, 0]);
  });

  it('rule 2 uses the newest report of the terminal even when the train later drops from the feed', () => {
    const state = day(feed(tick, [train('T1', [arrived])]),
      feed(tick + 1, [train('T1', [stop('Z', START + 60, 120)])]), feed(tick + 2));
    expect(totals(state).median).toBe(2);
  });

  it('uses time minus scheduled time only when delay is missing', () => {
    const state = day(feed(tick, [
      train('T1', [{ ...arrived, delay: undefined }]),
      train('T2', [{ ...arrived, delay: 0 }]),
    ]));
    expect(counts(state)).toEqual([2, 0, 0, 0]);
    expect(row(state).histogram.slice(1, 3)).toEqual([1, 1]);
  });

  it('does not measure NJ Transit’s 99-minute filler, however it is written', () => {
    const filler = stop('Z', START + 60, 5940);
    const state = day(feed(START + 6100, [
      train('T1', [stop('Y', START, 56), filler]),
      train('T2', [stop('Y', START, 56), { ...filler, delay: undefined }]),
      train('T3', [stop('Z', START + 60, 5939)]), train('T4', [stop('Z', START + 60, 5941)]),
    ]));
    expect(counts(state)).toEqual([2, 2, 0, 0]);
    expect(row(day(feed(START + 6100, [train('T1', [filler])]))).knowledge).toBe('no-delay');
  });

  it('rules 3, 8 and 11 bin the exact second boundaries and count early trains as on time', () => {
    const differences = [0, 59, 60, 340, 359, 360, 7259, 7260, -1];
    const state = day(feed(START + 8000, differences.map((delay, index) => train(String(index), [stop('Z', START + 60, delay)]))));
    const histogram = row(state).histogram;
    expect(histogram).toHaveLength(123);
    expect(histogram.flatMap((n, i) => n ? [[i, n]] : [])).toEqual([[0, 1], [1, 2], [2, 1], [6, 2], [7, 1], [121, 1], [122, 1]]);
    expect(totals(state)).toMatchObject({ measured: 9, onTimeShare: 6 / 9, median: 5, nineInTen: 'over' });
  });

  it('rule 4 reports a future or missing arrival as not measured, and never substitutes a reached intermediate stop', () => {
    const state = day(feed(tick, [
      train('T1', [arrived, stop('B', tick + 60)]),
      train('T2', [{ ...arrived, time: undefined }]),
    ]), feed(tick + 1));
    expect(counts(state)).toEqual([0, 2, 0, 0]);
    expect(totals(state).onTimeShare).toBeNull();
  });

  it('rule 5 uses explicit cancellation, can clear it, and excludes canceled trains from the histogram', () => {
    const running = day(feed(tick, [train('T1', [arrived])]));
    const canceled = foldTrainUpdates(running, feed(tick + 1, [train('T1', [], { canceled: true })]));
    expect(counts(canceled)).toEqual([0, 0, 0, 1]);
    expect(counts(foldTrainUpdates(canceled, feed(tick + 2, [train('T1', [arrived])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 6 counts an explicitly skipped last stop and clears it when the stop comes back', () => {
    const state = day(feed(tick, [train('T1', [{ ...arrived, skipped: true }])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
    expect(counts(foldTrainUpdates(state, feed(tick + 1, [train('T1', [arrived])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 6 preserves an unfinished removed terminal across answers and clears it when it comes back', () => {
    const pending = stop('B', tick + 60);
    const state = day(feed(tick, [train('T1', [arrived, pending])]),
      feed(tick + 1, [train('T1', [arrived])]), feed(tick + 2, [train('T1', [arrived])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
    expect(counts(foldTrainUpdates(state, feed(tick + 130, [train('T1', [arrived, pending])])))).toEqual([1, 0, 0, 0]);
  });

  it.each([0, 60])('rule 6 accepts a corrected terminal scheduled %i seconds later', (offset) => {
    const pending = stop('B', tick + 60);
    const state = day(feed(tick, [train('T1', [arrived, pending])]),
      feed(tick + 300, [train('T1', [arrived, stop('C', tick + 60 + offset, 120)])]));
    expect(totals(state)).toMatchObject({ measured: 1, cutShort: 0, median: 2 });
  });

  it('rule 6 never borrows the schedule of the stop before a last stop that has none (Neon #602)', () => {
    const unscheduled = { ...stop('B', tick + 1800), scheduledTime: undefined };
    const state = day(feed(tick, [train('T1', [arrived, unscheduled])]),
      feed(tick + 600, [train('T1', [arrived, stop('C', START + 360, 0)])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it('rule 6 keeps a finished train when the stop drops off and when the stop list then empties', () => {
    const earlier = stop('A', START + 1, 0);
    const state = day(feed(tick, [train('T1', [earlier, arrived])]), feed(tick + 1, [train('T1', [earlier])]));
    expect(totals(state)).toMatchObject({ measured: 1, cutShort: 0, median: 1 });
    expect(row(foldTrainUpdates(state, feed(tick + 2, [train('T1', [])])))).toEqual(row(state));
  });

  it('rule 6 recognizes a listed terminal with no repeated scheduled time', () => {
    const pending = stop('Z', tick + 1);
    const state = day(feed(tick, [train('T1', [pending])]),
      feed(tick + 62, [train('T1', [{ ...pending, scheduledTime: undefined }])]));
    expect(totals(state)).toMatchObject({ measured: 1, cutShort: 0, median: 1 });
  });

  it('rule 7 moves all-zero results to not measured and ignores a canceled train with a delay', () => {
    const state = day(feed(tick, [train('T1', [arrived])]), feed(tick + 1, [
      train('T1', [arrived], { canceled: true }), train('T2', [stop('Z', START + 60, 0)]),
    ]));
    expect(counts(state)).toEqual([0, 1, 0, 1]);
    expect(row(state).knowledge).toBe('not-known');
    expect(row(state).histogram.every(n => n === 0)).toBe(true);
  });

  it('rule 6 never measures a train at the stop before a dropped last stop that lists no schedule', () => {
    const dropped: TrainStop = { stopId: 'Z', skipped: true }, a = stop('A', START + 60);
    expect(counts(day(feed(tick, [train('T1', [a, dropped])])))).toEqual([0, 0, 1, 0]);
    // It stays cut short when the dropped stop leaves the list, and is measured there if it comes back.
    const gone = day(feed(tick, [train('T1', [a, dropped])]), feed(tick + 1, [train('T1', [a])]));
    expect(counts(gone)).toEqual([0, 0, 1, 0]);
    expect(counts(foldTrainUpdates(gone, feed(tick + 300, [train('T1', [a, stop('Z', tick + 60)])])))).toEqual([1, 0, 0, 0]);
    // A dropped stop on the way does not cut the train short.
    expect(counts(day(feed(tick, [train('T1', [a, { stopId: 'M', skipped: true }, stop('Z', START + 120)])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 6 counts a train as cut short when its new last stop shares the removed stop’s scheduled time', () => {
    const a = stop('A', START + 60), x = stop('X', tick + 60), y = stop('Y', tick + 60);
    const state = day(feed(tick, [train('T1', [a, x, y, stop('Z', tick + 60)])]), feed(tick + 300, [train('T1', [a, x])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it('rule 1 keeps a later stop ahead of a skipped one with no schedule, even at the same minute', () => {
    const skipped: TrainStop = { stopId: 'M', skipped: true };
    expect(counts(day(feed(tick, [train('T1', [stop('A', START + 60), skipped, arrived])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 1 takes a trailing stop with no schedule as the last one, reached only by its own time', () => {
    const answer = [train('T1', [stop('A', START + 60), { stopId: 'Z', time: tick + 60, delay: 60, skipped: false }])];
    const state = day(feed(tick, answer));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
    expect(counts(foldTrainUpdates(state, feed(tick + 60, answer)))).toEqual([1, 0, 0, 0]);
  });

  it('rule 1 keeps the latest scheduled stop last while an answer lists stops out of order', () => {
    const a = stop('A', START + 60), z = stop('Z', tick + 60);
    const state = day(feed(tick, [train('T1', [z, a])]), feed(tick + 1, [train('T1', [a, z])]));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
  });

  it('rule 1 passes over a stop with no schedule that follows an out-of-order one', () => {
    const answer = [train('T1', [stop('Z', tick + 60), stop('A', START + 60), { stopId: 'B', time: START + 120, skipped: false }])];
    const state = day(feed(tick, answer));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
    expect(counts(foldTrainUpdates(state, feed(tick + 300, answer)))).toEqual([1, 0, 0, 0]);
  });

  it('rule 1 never swaps a last stop that is still listed for one known to come before it', () => {
    const a = stop('A', START + 60);
    const state = day(feed(START + 600, [train('T1', [a, stop('Z', START + 1800)])]),
      feed(START + 700, [train('T1', [a, stop('M', START + 30, 0), { stopId: 'Z', time: START + 1860, skipped: false }])]));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
    expect(counts(foldTrainUpdates(state, feed(START + 2000, [train('T1', [a, stop('Z', START + 1800)])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 1 takes a known stop as the last one once an answer schedules it after the old last stop', () => {
    const a = stop('A', START + 60);
    const state = day(feed(START + 600, [train('T1', [a, stop('M', START + 1200), stop('Z', START + 1800)])]),
      feed(START + 2000, [train('T1', [a, stop('Z', START + 1800), stop('M', START + 2400)])]));
    expect(counts(state)).toEqual([0, 1, 0, 0]);
    expect(counts(foldTrainUpdates(state, feed(START + 2500, [train('T1', [a, stop('Z', START + 1800), stop('M', START + 2400)])])))).toEqual([1, 0, 0, 0]);
  });

  it('rule 6 does not let a new stop with no schedule stand in for a removed last stop', () => {
    const state = day(feed(tick, [train('T1', [stop('Z', tick + 60)])]),
      feed(tick + 300, [train('T1', [{ stopId: 'B', time: tick + 100, delay: 60, skipped: false }])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it('rule 6 keeps a train finished when its reached last stop is replaced by a later one', () => {
    const done = day(feed(tick, [train('T1', [arrived])]));
    expect(counts(done)).toEqual([1, 0, 0, 0]);
    expect(foldTrainUpdates(done, feed(tick + 300, [train('T1', [stop('C', tick + 900)])])).trains).toEqual(done.trains);
  });

  it('rule 6 counts a train as cut short when neither its removed last stop nor the new one lists a schedule', () => {
    const state = day(feed(tick, [train('T1', [{ stopId: 'Z', time: tick + 600, delay: 0, skipped: false }])]),
      feed(tick + 300, [train('T1', [{ stopId: 'B', time: tick + 100, delay: 0, skipped: false }])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it('rule 6 does not lend a new stop with no schedule the time of the stop before it', () => {
    const a = stop('A', tick + 60);
    const state = day(feed(tick, [train('T1', [a, stop('Z', tick + 60)])]),
      feed(tick + 300, [train('T1', [a, { stopId: 'C', time: tick + 90, delay: 30, skipped: false }])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it.each([[[stop('A', tick + 60)]], [[]]])('rule 6 remembers the last stop’s schedule when a later answer leaves it out', (before) => {
    const state = day(feed(tick, [train('T1', [...before, stop('Z', tick + 600)])]),
      feed(tick + 120, [train('T1', [...before, { stopId: 'Z', time: tick + 660, skipped: false }])]),
      feed(tick + 300, [train('T1', [...before, stop('C', tick + 180)])]));
    expect(counts(state)).toEqual([0, 0, 1, 0]);
  });

  it('rule 7 counts a cut-short train with a real delay in the line’s knowledge', () => {
    const state = day(feed(tick, [
      train('T1', [stop('Z', START + 60, 0)]),
      train('T2', [arrived, { ...stop('B', tick + 300, 0), skipped: true }]),
    ]));
    expect(row(state).knowledge).toBe('known');
    expect(counts(state)).toEqual([1, 0, 1, 0]);
  });

  it('rule 7 distinguishes no trains that ran and a run with no delay values from all-zero data', () => {
    const state = day(feed(tick, [
      train('T1', [arrived], { canceled: true }),
      train('T2', [{ stopId: 'Z', scheduledTime: START + 60, skipped: false }], { route: '11' }),
    ]));
    expect(row(state)).toMatchObject({ knowledge: 'no-delay', canceled: 1 });
    expect(row(state, 'NJCL')).toMatchObject({ knowledge: 'no-delay', notMeasured: 1 });
    expect(row(state, 'PRIN')).toMatchObject({ knowledge: 'no-delay', measured: 0, notMeasured: 0 });
  });

  it('rule 9 covers the window ends and treats ten minutes as allowed, one second more as partial', () => {
    const evenly = Array.from({ length: 143 }, (_, i) => feed(START + (i + 1) * 600));
    expect(finishTrainDay(day(...evenly)).completeness).toMatchObject({ complete: true, hours: 24, coveredHours: 24 });
    expect(finishTrainDay(day(feed(START + 601), ...evenly.slice(1))).completeness.complete).toBe(false);
    expect(finishTrainDay(day(feed(START), ...evenly.slice(0, -1))).completeness.complete).toBe(false);
  });

  it('rule 9 catches a frozen feed even though a save arrived every five minutes', () => {
    const state = day(...Array.from({ length: 289 }, (_, i) => {
      const at = START + i * 300;
      return feed(i >= 11 && i <= 15 ? START + 3000 : at, [], at);
    }));
    expect(finishTrainDay(state).completeness).toMatchObject({ complete: false, hours: 24, coveredHours: 23.5 });
  });

  it('rule 9 reports missing dates across a JSON restart even when coverage is full', () => {
    const first = day(feed(START, [train('T1', [], { startDate: undefined })]));
    let state = parseTrainLatenessState(JSON.parse(JSON.stringify(first)))!;
    for (let at = START + 600; at <= END; at += 600) state = foldTrainUpdates(state, feed(at));
    expect(finishTrainDay(state).completeness).toEqual({ complete: false, hours: 24, coveredHours: 24, missingStartDates: 1 });
    expect(counts(state)).toEqual([0, 0, 0, 0]);
  });

  it.each([
    ['20260307', '2026-03-07T09:00:00Z', '2026-03-08T08:00:00Z', 23],
    ['20261031', '2026-10-31T08:00:00Z', '2026-11-01T09:00:00Z', 25],
  ] as const)('rule 9 uses actual Eastern hours across the %s clock change', (date, from, to, hours) => {
    const start = Date.parse(from), end = Date.parse(to);
    expect(trainLatenessWindow(date)).toMatchObject({ start, end });
    let state = createTrainLatenessState(date);
    for (let at = start; at <= end; at += 600_000) state = foldTrainUpdates(state, feed(at / 1000));
    expect(finishTrainDay(state).completeness).toEqual({ complete: true, hours, coveredHours: hours, missingStartDates: 0 });
  });

  it('rule 10 counts only reported trains and separately counts unresolved lines', () => {
    const state = day(feed(tick, [train('T1', [arrived], { route: 'unknown' })]));
    expect(finishTrainDay(state).unknownLine).toBe(1);
    expect(finishTrainDay(state).rows.every(r => r.measured + r.notMeasured + r.cutShort + r.canceled === 0)).toBe(true);
  });

  it('rule 11 adds histograms and counts across known and not-known days', () => {
    const laterDay = (date: string, delays: number[]) => {
      const morning = trainLatenessWindow(date).start / 1000;
      return row(foldTrainUpdates(createTrainLatenessState(date), feed(morning + 1000,
        delays.map((delay, i) => train(String(i), [stop('Z', morning + 60, delay)], { startDate: date })))));
    };
    const known = row(day(feed(tick, [train('T1', [arrived])])));
    const late = laterDay('20261224', Array<number>(9).fill(430));
    const zeros = laterDay('20261225', [0, 0]);
    expect(zeros.knowledge).toBe('not-known');
    expect(addTrainDays([known, late, zeros])).toMatchObject({
      measured: 10, notMeasured: 2, onTimeShare: 0.1, median: 7, nineInTen: 8, knownDays: 2, allDays: 3,
    });
  });

  it.each([[-1, 'early'], [7260, 'over']] as const)('rule 11 leaves both percentiles open for %i seconds', (delay, bound) => {
    const state = day(feed(START + 8000, [train('T1', [stop('Z', START + 60, delay)])]));
    expect(totals(state)).toMatchObject({ median: bound, nineInTen: bound });
  });

  it('skips repeated, equal and older feed times whole, including their missing dates and cancellations', () => {
    const first = feed(tick, [train('T1', [arrived])]);
    const ignored = [train('T1', [], { canceled: true }), train('T2', [], { startDate: undefined })];
    expect(day(first, first, feed(tick, ignored, tick + 1), feed(tick - 1, ignored, tick + 2))).toEqual(day(first));
    expect(counts(day(first, feed(tick, ignored, tick + 1)))).toEqual([1, 0, 0, 0]);
  });

  it('sorts out-of-order archive names by saved time across prefixes and keeps the first save of a feed time', () => {
    const first = feed(tick, [train('T1', [arrived])]);
    const later = feed(tick, [train('T1', [], { canceled: true })], tick + 1);
    const firstName = `raw/z/${first.savedAt}-first.pb.gz`;
    const laterName = `raw/a/${later.savedAt}-later.pb.gz`;
    const packName = `packs/q/${(tick + 2) * 1000}-${(tick + 3) * 1000}-hash.pack`;
    const files = [packName, laterName, firstName], answers = { [firstName]: first, [laterName]: later };
    const sorted = sortTrainUpdateFiles(files);
    expect(sorted).toEqual([firstName, laterName, packName]);
    expect(files).toEqual([packName, laterName, firstName]);
    expect(finishTrainDay(day(...sorted.slice(0, 2).map(name => answers[name]!)))).toEqual(finishTrainDay(day(first, later)));
  });

  it('restarts from plain JSON after every answer and rejects broken checkpoints', () => {
    const terminal = stop('Z', END + 90);
    const feeds = [
      feed(tick, [train('T1', [arrived]), train('T2', [], { startDate: undefined })]),
      feed(END, [train('T3', [terminal])]),
      feed(END + 160, [train('T3', [terminal])]),
    ];
    let state = createTrainLatenessState(DATE);
    for (const answer of feeds) {
      const next = foldTrainUpdates(state, answer);
      state = parseTrainLatenessState(JSON.parse(JSON.stringify(next)))!;
      expect(state).toEqual(next);
    }
    expect(finishTrainDay(state)).toEqual(finishTrainDay(day(...feeds)));
    expect(parseTrainLatenessState({ ...state, date: '20260230' })).toBeUndefined();
    expect(parseTrainLatenessState({ ...state, missingStartDates: -1 })).toBeUndefined();
    expect(parseTrainLatenessState({ ...state, trains: { T1: { line: 'NEC' } } })).toBeUndefined();
    expect(parseTrainLatenessState({ ...state, coveredSeconds: Number.NaN })).toBeUndefined();
    expect(parseTrainLatenessState({ ...state, running: 'yes' })).toBeUndefined();
  });
});

describe('train lateness protobuf decoder', () => {
  const rt = bindings.transit_realtime;
  const wire = (message: bindings.transit_realtime.IFeedMessage) => rt.FeedMessage.encode(message).finish();

  it('keeps train entity IDs separate when both GTFS trip IDs are empty, including an explicit zero and a missing delay', () => {
    const bytes = wire({ header: { gtfsRealtimeVersion: '2.0', timestamp: tick }, entity: [
      { id: 'T1', tripUpdate: { vehicle: { label: 'different' }, trip: { tripId: '', startDate: DATE, routeId: '10' },
        stopTimeUpdate: [{ stopId: 'Z', arrival: { scheduledTime: START + 60, time: START + 120 } }] } },
      { id: 'T2', tripUpdate: { trip: { tripId: '', startDate: DATE, routeId: '10' },
        stopTimeUpdate: [{ stopId: 'Z', arrival: { scheduledTime: START + 60, time: START + 120, delay: 0 } }] } },
    ] });
    const decoded = decodeTrainLatenessFeed(bytes, (tick + 1) * 1000)!;
    expect(decoded.header.timestamp).toBe(tick);
    expect(decoded.savedAt).toBe((tick + 1) * 1000);
    expect(decoded.trains.map(t => [t.trainNumber, t.stops[0]?.delay])).toEqual([['T1', undefined], ['T2', 0]]);
    expect(row(day(decoded))).toMatchObject({ measured: 2, knowledge: 'known' });
    expect(row(day(decoded)).histogram.slice(1, 3)).toEqual([1, 1]);
  });

  it('reads cancel and skip flags and uses departure schedule only to identify a stop without an arrival schedule', () => {
    const bytes = wire({ header: { gtfsRealtimeVersion: '2.0', timestamp: tick }, entity: [
      { id: 'T1', tripUpdate: { trip: { startDate: DATE, routeId: '10', scheduleRelationship: 3 } } },
      { id: 'T2', tripUpdate: { trip: { startDate: DATE, routeId: '10' }, stopTimeUpdate: [
        { stopId: 'A', arrival: { scheduledTime: START + 60, time: START + 120, delay: 60 } },
        { stopId: 'Z', scheduleRelationship: 1, departure: { scheduledTime: START + 180, time: START + 240, delay: 60 } },
      ] } },
      { id: 'T3', tripUpdate: { trip: { routeId: '10' }, stopTimeUpdate: [
        { stopId: 'Z', departure: { scheduledTime: START + 180, time: START + 240, delay: 60 } },
      ] } },
    ] });
    const decoded = decodeTrainLatenessFeed(bytes, tick * 1000)!;
    expect(decoded.trains[2]?.stops[0]).toEqual({ stopId: 'Z', departureScheduledTime: START + 180, skipped: false });
    expect(counts(day(decoded))).toEqual([0, 0, 1, 1]);
    expect(finishTrainDay(day(decoded)).completeness.missingStartDates).toBe(1);
  });

  it('refuses malformed bytes, a missing feed clock and a partial answer', () => {
    expect(decodeTrainLatenessFeed(Uint8Array.of(255), tick * 1000)).toBeUndefined();
    expect(decodeTrainLatenessFeed(wire({ header: { gtfsRealtimeVersion: '2.0' } }), tick * 1000)).toBeUndefined();
    const partial = { gtfsRealtimeVersion: '2.0', timestamp: tick, incrementality: rt.FeedHeader.Incrementality.DIFFERENTIAL };
    expect(decodeTrainLatenessFeed(wire({ header: partial }), tick * 1000)).toBeUndefined();
  });

  it('does not calculate an arrival delay using the departure schedule', () => {
    const bytes = wire({ header: { gtfsRealtimeVersion: '2.0', timestamp: tick }, entity: [
      { id: 'T1', tripUpdate: { trip: { startDate: DATE, routeId: '10' }, stopTimeUpdate: [
        { stopId: 'Z', arrival: { time: START + 120 }, departure: { scheduledTime: START + 180 } },
      ] } },
    ] });
    expect(row(day(decodeTrainLatenessFeed(bytes, tick * 1000)!))).toMatchObject({
      measured: 0, notMeasured: 1, knowledge: 'no-delay',
    });
  });
});
