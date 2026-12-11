import { describe, expect, it } from 'vitest';
import { FEED_RULES, busDvInService, checkBusPair, checkCoverage, checkFeeds, checkRiverLine, dataChecksStatus,
  type CoverageAnswer, type FeedAnswers, type FeedGroup, type FeedKey } from '../../worker/data-checks';

const POLL = 30_000, MINUTE = 60_000;
const timed = (at: number, count: number) => ({ at, count });
const good = (at: number) => ({ at, rows: 4, vehicles: 4 });
const duplicate = (at: number) => ({ at, rows: 5, vehicles: 4 });
const busEcho = (at: number) => ({ ...duplicate(at), lightRail: 'same-as-bus' as const });
const groups = new Set<FeedGroup>(['bus', 'bus-alerts', 'rail', 'busdv', 'traffic', 'weather', 'raildata']);
const inService = new Set<FeedKey>(['busdv-poll/getVehicleLocations:BUS']);

describe('collection data checks', () => {
  it('raises repeats on the third bad answer and clears on the next clean one', () => {
    let coverage = checkCoverage(undefined, { BUS: duplicate(0) });
    coverage = checkCoverage(coverage, { BUS: good(POLL) });
    for (let i = 2; i <= 4; i++) {
      coverage = checkCoverage(coverage, { BUS: duplicate(i * POLL) });
      expect(dataChecksStatus({ coverage }).flags).toEqual(i === 4 ? ['busdv-repeats'] : []);
    }
    expect(dataChecksStatus({ coverage }).busDvRepeats).toEqual({ BUS: { rows: 5, vehicles: 4 } });
    coverage = checkCoverage(coverage, { BUS: good(5 * POLL) });
    expect(dataChecksStatus({ coverage }).flags).toEqual([]);
  });

  it('uses three fresh answers per rail mode despite retained coverage and intervening Worker polls', () => {
    let coverage: ReturnType<typeof checkCoverage> | undefined;
    let nlr: CoverageAnswer = busEcho(0);
    for (let poll = 0; poll <= 9; poll++) {
      if (poll % 3 === 0) nlr = poll === 9 ? { ...good(poll * POLL), lightRail: 'ok' } : busEcho(poll * POLL);
      coverage = checkCoverage(coverage, { BUS: good(poll * POLL), NLR: nlr,
        ...(poll % 3 === 1 ? { HBLR: good(poll * POLL) } : poll % 3 === 2 ? { RL: good(poll * POLL) } : {}) });
      expect(dataChecksStatus({ coverage }).flags).toEqual(poll >= 6 && poll < 9 ? ['busdv-repeats', 'lightrail-same-as-bus:NLR'] : []);
    }
  });

  it('can flag a same-as-bus answer with no duplicates', () => {
    let coverage: ReturnType<typeof checkCoverage> | undefined;
    for (let i = 0; i < 3; i++) coverage = checkCoverage(coverage, { HBLR: { ...good(i), lightRail: 'same-as-bus' } });
    expect(dataChecksStatus({ coverage }).flags).toEqual(['lightrail-same-as-bus:HBLR']);
  });

  it('requires three pairs over 20 percent and clears at exactly 20 percent of the larger count', () => {
    let pair: ReturnType<typeof checkBusPair> | undefined;
    for (let i = 0; i < 3; i++) {
      const at = i * POLL;
      pair = checkBusPair(pair, timed(at, 79), [timed(at, 100)], at);
      expect(dataChecksStatus({ pair }).flags).toEqual(i === 2 ? ['bus-feeds-disagree'] : []);
    }
    pair = checkBusPair(pair, timed(3 * POLL, 100), [timed(3 * POLL, 80)], 3 * POLL);
    expect(dataChecksStatus({ pair })).toMatchObject({ flags: [], busDvVsGtfsRt: { busDv: 100, gtfsRt: 80, gapPercent: 20, minutesApart: 0 } });
    pair = checkBusPair(pair, timed(4 * POLL, 0), [timed(4 * POLL, 0)], 4 * POLL);
    expect(dataChecksStatus({ pair }).busDvVsGtfsRt?.gapPercent).toBe(0);
  });

  it('waits for the closest earlier or later positions save and excludes exactly two minutes', () => {
    const bus = timed(3 * MINUTE, 50);
    const pending = checkBusPair(undefined, bus, [timed(bus.at - 10_000, 11)], bus.at + 3_000);
    expect(dataChecksStatus({ pair: pending }).busDvVsGtfsRt).toBeNull();
    const paired = checkBusPair(pending, undefined, [timed(bus.at + 5_000, 51)], bus.at + 5_000);
    expect(dataChecksStatus({ pair: paired }).busDvVsGtfsRt).toMatchObject({ gtfsRt: 51, minutesApart: 5_000 / MINUTE });
    for (const gap of [2 * MINUTE - 1, 2 * MINUTE, 2 * MINUTE + 1]) {
      const pair = checkBusPair(undefined, bus, [timed(bus.at - gap, 51)], bus.at + 2 * MINUTE + 1);
      expect(dataChecksStatus({ pair }).busDvVsGtfsRt === null).toBe(gap >= 2 * MINUTE);
    }
  });

  it('holds River Line below half for 30 elapsed minutes and clears at half or with zero service', () => {
    let river = checkRiverLine(undefined, timed(0, 2), 5, true);
    for (let t = 3 * MINUTE; t < 30 * MINUTE; t += 3 * MINUTE) river = checkRiverLine(river, timed(t, 2), 5, true);
    river = checkRiverLine(river, timed(30 * MINUTE - 1, 2), 5, true);
    expect(dataChecksStatus({ river })).toMatchObject({ flags: [], riverLine: { cars: 2, trips: 5, lowSince: 0 } });
    river = checkRiverLine(river, undefined, 5, false);
    expect(dataChecksStatus({ river }).flags).toEqual([]);
    river = checkRiverLine(river, timed(30 * MINUTE, 2), 5, true);
    expect(dataChecksStatus({ river }).flags).toEqual(['river-line-low']);
    expect(dataChecksStatus({ river: checkRiverLine(river, timed(31 * MINUTE, 2), 4, true) }).flags).toEqual([]);
    expect(dataChecksStatus({ river: checkRiverLine(river, undefined, 0, false) }).riverLine).toEqual({ cars: 2, trips: 0, lowSince: null });
    expect(dataChecksStatus({ river: checkRiverLine(river, undefined, 5, true) }).riverLine).toBeNull();
    expect(dataChecksStatus({ river: checkRiverLine(river, timed(31 * MINUTE, 0), null, true) }).riverLine).toBeNull();
  });

  it('restarts the River Line hold after a recording pause', () => {
    let river = checkRiverLine(undefined, timed(0, 2), 5, true);
    river = checkRiverLine(river, undefined, 5, false);
    river = checkRiverLine(river, timed(40 * MINUTE, 2), 5, true);
    expect(dataChecksStatus({ river })).toMatchObject({ flags: [], riverLine: { lowSince: 40 * MINUTE } });
  });

  it('keeps a confirmed empty light rail warning until a readable answer has records', () => {
    const key = 'busdv-poll/getVehicleLocations:NLR';
    const nlr = new Set<FeedKey>([key]);
    let feeds: ReturnType<typeof checkFeeds> | undefined;
    for (let i = 0; i < 3; i++) feeds = checkFeeds(feeds, { [key]: { at: i * 3 * POLL, records: 0 } }, groups, nlr, i * 3 * POLL);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('empty');
    feeds = checkFeeds(feeds, { [key]: { at: 9 * POLL, records: 0 } }, groups, new Set(), 9 * POLL);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('empty');
    // One malformed answer is not yet an unreadable warning, and it is not a recovery either (Codex review of #352).
    feeds = checkFeeds(feeds, { [key]: { at: 10 * POLL, records: null, invalid: true } }, groups, new Set(), 10 * POLL);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('empty');
    feeds = checkFeeds(feeds, { [key]: { at: 12 * POLL, records: 3 } }, groups, new Set(), 12 * POLL);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('ok');
  });

  it('counts failed on-demand trip stop requests, not hours with no request', () => {
    const key = 'busdv-poll/getTripStops';
    let feeds = checkFeeds(undefined, { [key]: { at: 0, records: 5 } }, groups, inService, 0);
    feeds = checkFeeds(feeds, {}, groups, inService, 5 * 60 * MINUTE);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('ok');
    for (let i = 1; i <= 3; i++) {
      const at = 5 * 60 * MINUTE + i * POLL;
      feeds = checkFeeds(feeds, { [key]: { at, records: null, missed: true } }, groups, inService, at);
      expect(dataChecksStatus({ feeds }).feeds[key]).toBe(i === 3 ? 'no-answer' : 'ok');
    }
    feeds = checkFeeds(feeds, { [key]: { at: 6 * 60 * MINUTE, records: 2 } }, groups, inService, 6 * 60 * MINUTE);
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('ok');
  });

  it.each([['unreadable', { records: null }], ['empty', { records: 0 }], ['empty', { records: null, emptyBody: true as const }]] as const)
  ('requires three %s answers and clears on one clean answer', (health, sample) => {
    let feeds: ReturnType<typeof checkFeeds> | undefined;
    for (let i = 0; i < 3; i++) {
      const at = i * POLL;
      feeds = checkFeeds(feeds, { getVehiclePositions: { at, ...sample } }, groups, inService, at);
      expect(dataChecksStatus({ feeds }).feeds.getVehiclePositions).toBe(i === 2 ? health : 'ok');
    }
    feeds = checkFeeds(feeds, { getVehiclePositions: { at: 3 * POLL, records: 1 } }, groups, inService, 3 * POLL);
    expect(dataChecksStatus({ feeds }).feeds.getVehiclePositions).toBe('ok');
  });

  it('applies BUSDV2 empty only where service is present', () => {
    const key = 'busdv-poll/getVehicleLocations:BUS';
    const sample = (at: number) => ({ [key]: { at, records: 0 } });
    let feeds: ReturnType<typeof checkFeeds> | undefined;
    for (let i = 0; i < 6; i++) {
      const at = i * POLL;
      feeds = checkFeeds(feeds, sample(at), new Set(['busdv']), i < 3 ? new Set() : inService, at);
      expect(dataChecksStatus({ feeds }).feeds[key]).toBe(i === 5 ? 'empty' : 'ok');
    }
    expect(busDvInService({}, { at: 0, records: 10 }, 0, 0)).toContain(key);
    expect(busDvInService({}, { at: 0, records: 10 }, 0, 0)).not.toContain('busdv-poll/getVehicleLocations:RL');
  });

  it('keeps light rail service evidence through the three-answer empty hold, despite processing delays', () => {
    const key = 'busdv-poll/getVehicleLocations:NLR', gap = 3 * POLL;
    const coverage = { NLR: { at: 0, rows: 4, vehicles: 4, repeats: 0, same: 0, runningAt: 0 } };
    let feeds: ReturnType<typeof checkFeeds> | undefined;
    for (let i = 1; i <= 3; i++) {
      const at = i * gap + 1000;
      feeds = checkFeeds(feeds, { [key]: { at: i * gap, records: 0 } }, new Set(['busdv']), busDvInService(coverage, undefined, null, at), at);
    }
    expect(dataChecksStatus({ feeds }).feeds[key]).toBe('empty');
    expect(busDvInService(coverage, undefined, null, 5 * gap)).not.toContain(key);
  });

  it('raises no-answer at three expected gaps, including when no answer has ever arrived', () => {
    let state = checkFeeds(undefined, {}, new Set(['bus']), new Set(), 0);
    state = checkFeeds(state, {}, new Set(['bus']), new Set(), 3 * POLL - 1);
    expect(dataChecksStatus({ feeds: state }).flags).toEqual([]);
    state = checkFeeds(state, {}, new Set(['bus']), new Set(), 3 * POLL);
    expect(dataChecksStatus({ feeds: state }).flags).toContain('feed-no-answer:getVehiclePositions');
    state = checkFeeds(state, { getVehiclePositions: { at: 3 * POLL, records: 1 } }, new Set(['bus']), new Set(), 3 * POLL);
    expect(dataChecksStatus({ feeds: state }).feeds.getVehiclePositions).toBe('ok');
    state = checkFeeds(state, {}, new Set(['bus']), new Set(), 6 * POLL);
    expect(dataChecksStatus({ feeds: state }).feeds.getVehiclePositions).toBe('no-answer');
  });

  it('keeps healthy zero alerts, zero-byte alerts, a frozen forecast and tooLarge samples quiet', () => {
    let feeds: ReturnType<typeof checkFeeds> | undefined;
    for (let i = 0; i < 5; i++) {
      const at = i * MINUTE;
      const answers: FeedAnswers = { getAlerts: { at, records: 0 }, 'rail-getAlerts': { at, records: null, emptyBody: true },
        'weather-poll/forecastHourly': { at, records: 1, digest: 'constant' },
        'raildata-getStationSchedule': { at, records: null, tooLarge: true } };
      feeds = checkFeeds(feeds, answers, groups, inService, at);
      const status = dataChecksStatus({ feeds });
      for (const key of Object.keys(answers) as FeedKey[]) {
        expect(status.feeds[key]).toBe('ok');
        expect(status.flags.some(flag => flag.endsWith(':' + key))).toBe(false);
      }
    }
  });

  it('holds an unchanged digest for three gaps across a checkpoint and clears on a changed digest', () => {
    const sample = (at: number, digest = 'a') => ({ getTripUpdates: { at, records: 1, digest } });
    let feeds = checkFeeds(undefined, sample(0), groups, inService, 0);
    feeds = JSON.parse(JSON.stringify(checkFeeds(feeds, sample(POLL), groups, inService, POLL)));
    feeds = checkFeeds(feeds, sample(3 * POLL - 1), groups, inService, 3 * POLL - 1);
    expect(dataChecksStatus({ feeds }).feeds.getTripUpdates).toBe('ok');
    feeds = checkFeeds(feeds, sample(3 * POLL), groups, inService, 3 * POLL);
    expect(dataChecksStatus({ feeds }).flags).toContain('feed-unchanged:getTripUpdates');
    feeds = checkFeeds(feeds, sample(4 * POLL, 'b'), groups, inService, 4 * POLL);
    expect(dataChecksStatus({ feeds }).feeds.getTripUpdates).toBe('ok');
    expect(FEED_RULES['rail-getTripUpdates'].digest).toBe(true);
  });
});

it('flags the real River Line table expiration on collection health at Eastern midnight without a poll', async () => {
  const { createFeedClass } = await import('../../worker/service');
  const { liveDataset } = await import('../helpers/liveBus');
  let now = Date.parse('2027-05-25T03:59:59Z'), requests = 0;
  const Feed = createFeedClass(liveDataset, async () => { requests++; throw new Error('unexpected poll'); }, () => now);
  const storage = { get: async () => undefined, put: async () => {} };
  const actor = new Feed({ storage, blockConcurrencyWhile: callback => callback() }, { BUSDV_RAW: 'enabled', NJT_API_USERNAME: '', NJT_API_PASSWORD: '', FEED: null as never });
  const request = () => actor.fetch(new Request('https://worker.invalid/v1/collection'));
  expect((await (await request()).json()).collection.dataChecks).not.toHaveProperty('riverLineTable');
  now += 1000;
  expect((await (await request()).json()).collection.dataChecks).toMatchObject({ riverLine: null, riverLineTable: 'expired', flags: [] });
  expect(requests).toBe(0);
});
