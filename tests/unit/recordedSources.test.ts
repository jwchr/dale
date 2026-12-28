import { describe, expect, it } from 'vitest';
import { FEED_RULES } from '../../worker/data-checks';
import { flagWords, HEALTH_WORDS, itemLight, itemRecords, RECORDED_SOURCES, shownFlags } from '../../src/domain/recordedSources';

const listed = RECORDED_SOURCES.flatMap(s => [s.bundle, ...s.items.flatMap(i => i.feeds)]);

describe('every recorded feed is on the Health list', () => {
  it('lists every feed the Worker checks (a new Worker feed fails here until it gets a line)', () => {
    expect(Object.keys(FEED_RULES).filter(k => !listed.includes(k))).toEqual([]);
  });
  it('lists nothing the Worker does not check, and each item feed once', () => {
    const itemFeeds = RECORDED_SOURCES.flatMap(s => s.items.flatMap(i => i.feeds));
    expect(listed.filter(k => !(k in FEED_RULES))).toEqual([]);
    expect(new Set(itemFeeds).size).toBe(itemFeeds.length);
  });
  it('has English and Spanish for every source and item', () => {
    for (const s of RECORDED_SOURCES) for (const t of [s, ...s.items]) { expect(t.en).toBeTruthy(); expect(t.es).toBeTruthy(); }
  });
});

describe('itemLight', () => {
  it('is green only when every feed was checked ok', () => {
    expect(itemLight(['a', 'b'], { a: 'ok', b: 'ok' })).toEqual({ light: 'ok' });
    expect(itemLight(['a', 'b'], { a: 'ok' })).toEqual({ light: 'unknown' });
    expect(itemLight(['a'], {})).toEqual({ light: 'unknown' });
  });
  it('is red with the reason when any feed is not ok, even if another is unchecked', () => {
    expect(itemLight(['a', 'b'], { b: 'no-answer' })).toEqual({ light: 'problem', worst: 'no-answer' });
    expect(itemLight(['a', 'b'], { a: 'ok', b: 'empty' })).toEqual({ light: 'problem', worst: 'empty' });
  });
  it('an unknown Worker status is a problem in plain words, never green or hidden', () => {
    expect(itemLight(['a'], { a: 'other' })).toEqual({ light: 'problem', worst: 'other' });
    expect(HEALTH_WORDS.other).toEqual(['Not working', 'No funciona']);
  });
});

describe('itemRecords', () => {
  it('adds counts and keeps the oldest save time', () => {
    expect(itemRecords(['a', 'b'], { a: { at: 20, records: 3 }, b: { at: 10, records: 4 } })).toEqual({ records: 7, at: 10 });
  });
  it('is unknown when any feed has no count, never a partial sum', () => {
    expect(itemRecords(['a', 'b'], { a: { at: 20, records: 3 } })).toBeNull();
  });
});

it('leaves out the harmless repeats, and only those', () => {
  expect(shownFlags(['busdv-repeats', 'river-line-low', 'something-new'])).toEqual(['river-line-low', 'something-new']);
});

it('turns Worker warnings into words and keeps unknown codes visible', () => {
  expect(flagWords('river-line-low')[0]).toMatch(/River Line/);
  expect(flagWords('lightrail-same-as-bus:NLR')[0]).toMatch(/NLR/);
  expect(flagWords('something-new')).toEqual(['something-new', 'something-new']);
});
