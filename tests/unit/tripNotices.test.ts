import { describe, expect, it } from 'vitest';
import type { LatestItem, LatestResponse } from '../../src/domain/latestReadings';
import { crossingReading, noticeCurrent, tripLines, tripNotices } from '../../src/domain/tripNotices';
import type { Dataset } from '../../src/domain/types';

// Synthetic notices in the shape NJ Transit's bus feed uses.
const now = Date.parse('2026-12-18T17:02:00Z'), today = '20261218', noon = 12 * 60 + 2;
const link = 'https://www.njtransit.com/node/1';
const notice = (line: string, description: string, posted = 'Dec 16, 2026 02:00:00 PM', over: LatestItem = {}): LatestItem =>
  ({ title: `BUS ${line} - ${posted}`, description, pubDate: posted, link, ...over });
const latest = (items: LatestItem[], receivedAt: number | undefined = now - 60_000): LatestResponse => ({
  v: 1, at: now, sources: [{ name: 'njtBusAdvisories', group: 'transit-notices', agency: 'NJ Transit', ...(receivedAt !== undefined && { receivedAt }), items }],
});
const read = (items: LatestItem[], lines = ['163', '165'], receivedAt?: number) => tripNotices(latest(items, receivedAt), lines, today, now);

describe('noticeCurrent', () => {
  it.each([
    ['Detour for Route No. 165 – Friday, December 18, 2026', true],
    ['Detour for Route No. 165 – Thursday, December 17, 2026', false],
    ['Detour for Route No. 165 – Monday, December 28, 2026', true],
    // Two days, one still ahead; the first has no year of its own.
    ['Service Adjustments – Thursday, December 17, & Thursday, December 31, 2026', true],
    ['Service Adjustments – Tuesday, December 15, & Wednesday, December 16, 2026', false],
    // Across New Year: each day keeps its own year.
    ['Detour – Thursday, December 31, 2026 through Saturday, January 2, 2027', true],
    ['Detour – December 1, 2026 Until Further Notice', true],
    ['Stops Changed – Effective Wednesday, December 9, 2026', true],
    ['Stops Changed – Effective Monday, November 2, 2026', false],
    ['Service Update – Beginning Saturday, January 9, 2027', true],
    // Days that share one month name: the last one counts.
    ['Detour – December 16-20, 2026', true],
    ['Detour – December 16 – 18, 2026', true],
    ['Detour – December 16 through 20, 2026', true],
    ['Service Adjustments – December 15, 16 & 31, 2026', true],
    ['Detour – December 14-16, 2026', false],
    // An end date ends it, also when it says "beginning" or "effective" (Codex on #566).
    ['Bus Detour for Route No. 165 beginning December 1, 2026 through December 2, 2026', false],
    ['Detour – Beginning Tuesday, December 1, 2026 through Friday, December 18, 2026', true],
    ['Detour – Effective December 1, 7 AM, until Thursday, December 17, 2026', false],
    ['Detour – Beginning December 1 to December 2, 2026', false],
    ['Detour – Starting December 1-2, 2026', false],
    ['Detour – Starting December 1 through 17, 2026', false],
    // Every way of writing the last day is read, so a detour still running stays up (Codex on #568).
    ['Detour beginning December 1 until 17, 2026', false],
    ['Detour beginning December 1 until 18, 2026', true],
    ['Detour beginning December 1 thru 18, 2026', true],
    ['Detour beginning December 1 to 18, 2026', true],
    ['Detour beginning December 1–18, 2026', true],
    // These name no end date, so the change lasts.
    ['Stops Changed – Effective December 1, 2026, Monday through Friday', true],
    ['Stops Changed – Effective December 1, 2026, 7 AM to 9 AM', true],
    ['Stops Changed – Effective Tuesday, December 1 and Wednesday, December 2, 2026', true],
    ['Stops Changed – Effective December 1 to 9 PM', true],
    // A clock time after the day is not a day.
    ['Detour – December 16, 2026, 8 AM to 11 PM', false],
    ['Route No. 165: elevator out of service', true],
  ])('%s: %s', (text, shown) => expect(noticeCurrent(text, undefined, today)).toBe(shown));
  it.each(['Detour – December 16, 20:30 to 23:00', 'Detour – December 16, 8 p.m. to 11 PM', 'Detour – December 16 to 20 PM'])(
    'a clock time without a year after it is not a day either: %s', text => expect(noticeCurrent(text, '20261215', today)).toBe(false));
  it.each([
    ['Detour – December 31, 2026 through January 2', undefined],
    ['Detour – December 31 through January 2, 2027', undefined],
    ['Detour – December 31 through January 2', '20261230'],
  ])('a range over New Year ends on its last day, whichever year is left out: %s', (text, posted) => {
    expect(noticeCurrent(text, posted, '20270102')).toBe(true);
    expect(noticeCurrent(text, posted, '20270103')).toBe(false);
  });
  it('each day keeps its own year', () => {
    expect(noticeCurrent('Detour – Thursday, December 31, 2026 through Saturday, January 2, 2027', undefined, '20270110')).toBe(false);
  });
  it('an undated or "effective immediately" notice counts from its posting', () => {
    expect(noticeCurrent('Stop Relocated – Effective Immediately', '20261118', today)).toBe(true); // 30 days
    expect(noticeCurrent('Stop Relocated – Effective Immediately', '20261117', today)).toBe(false);
    expect(noticeCurrent('Detour – December 17', '20261216', today)).toBe(false);
  });
  it.each(['until', 'through', 'thru', 'to', '-', '–'])('a detour posted on its first day stays up to its last one: December 1 %s 18', word => {
    const text = `Detour beginning December 1 ${word} 18, 2026`;
    expect(noticeCurrent(text, '20261201', today)).toBe(true);
    expect(noticeCurrent(text, '20261201', '20261219')).toBe(false);
  });
});

describe('tripNotices', () => {
  it('keeps only the rider\'s lines, joins a notice repeated for each line, and puts detours first', () => {
    const shared = 'Stops Added for Route Nos. 163, 165 & 168 – Monday, December 28, 2026', detour = 'Bus Detour for Route No. 165 – Monday, December 21, 2026';
    expect(read([notice('168', shared), notice('165', shared), notice('163', shared), notice('16', 'Route 16 only'), notice('165', detour, 'Dec 02, 2026 09:00:00 AM')])).toEqual([
      { text: detour, lines: ['165'], link, posted: '20261202', detour: true },
      { text: shared, lines: ['163', '165'], link, posted: '20261216', detour: false },
    ]);
  });
  it('a letter after the number is the same line, and a train or unreadable title is skipped', () => {
    expect(read([notice('165T', 'One'), { title: 'MOBO - Dec 16, 2026', description: 'Two' }, { title: 165, description: 'Three' }, notice('165', '  ')]).map(n => n.text)).toEqual(['One']);
  });
  it('leaves out a link that is not NJ Transit\'s', () => {
    expect(read([notice('165', 'One', undefined, { link: 'https://example.com/a' })])[0]).not.toHaveProperty('link');
  });
  it('a list Dale has not been able to read for over 6 hours, or ever, is not shown', () => {
    expect(read([notice('165', 'One')], ['165'], now - 6 * 3_600_000)).toHaveLength(1);
    expect(read([notice('165', 'One')], ['165'], now - 6 * 3_600_000 - 1)).toEqual([]);
    const never = latest([notice('165', 'One')]); delete never.sources[0]!.receivedAt;
    expect(tripNotices(never, ['165'], today, now)).toEqual([]);
    expect(tripNotices({ v: 1, at: now, sources: [] }, ['165'], today, now)).toEqual([]);
  });
});

describe('crossingReading', () => {
  const ny: LatestItem = { crossingDisplayName: 'Lincoln Tunnel', travelDirection: 'ToNY', routeTravelTime: 12, timeStamp: '11:59 AM', isDataAvailable: true, isCrossingClosed: false };
  const nj: LatestItem = { ...ny, travelDirection: 'ToNJ', routeTravelTime: 6 };
  const tunnel = (items: LatestItem[], toNewYork = true, minute = noon, receivedAt = now - 60_000) =>
    crossingReading({ name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt, items }, now, minute,
      item => item.crossingDisplayName === 'Lincoln Tunnel' && item.travelDirection === (toNewYork ? 'ToNY' : 'ToNJ'));
  it('reads the rider\'s own direction of the Lincoln Tunnel', () => {
    const holland = { ...ny, crossingDisplayName: 'Holland Tunnel' };
    expect(tunnel([holland, nj, ny])).toBe(ny);
    expect(tunnel([holland, nj, ny], false)).toBe(nj);
    expect(tunnel([holland])).toBeUndefined();
  });
  it('an old reading is not shown as the time now, by either clock', () => {
    expect(tunnel([ny], true, noon, now - 15 * 60_000)).toBe(ny);
    expect(tunnel([ny], true, noon, now - 15 * 60_000 - 1)).toBeUndefined();
    expect(tunnel([ny], true, 12 * 60 + 14)).toBe(ny);
    expect(tunnel([ny], true, 12 * 60 + 15)).toBeUndefined();
    expect(tunnel([ny], true, 11 * 60 + 57)).toBe(ny); // Port Authority's clock 2 minutes ahead
    expect(tunnel([ny], true, 23 * 60 + 59)).toBeUndefined();
    expect(tunnel([{ ...ny, timeStamp: '11:58 PM' }], true, 3)).toBeDefined(); // across midnight
    expect(tunnel([{ ...ny, timeStamp: '12:01 PM' }])).toBeDefined();
    expect(tunnel([{ ...ny, timeStamp: '12:01 AM' }], true, 3)).toBeDefined();
    for (const timeStamp of ['', '25:00 PM', 'noon']) expect(tunnel([{ ...ny, timeStamp }])).toBeUndefined();
  });
  it('a closed tunnel shows even with no minutes; no minutes alone shows nothing', () => {
    expect(tunnel([{ ...ny, isCrossingClosed: true, routeTravelTime: 0, isDataAvailable: false }])).toBeDefined();
    expect(tunnel([{ ...ny, routeTravelTime: 0 }])).toBeUndefined();
    expect(tunnel([{ ...ny, isDataAvailable: false }])).toBeUndefined();
  });
});

describe('tripLines', () => {
  const ds = {
    routes: [{ id: 'a', shortName: '165P' }, { id: 'b', shortName: '163' }, { id: 'c', shortName: '165' }, { id: 'd', shortName: '16' }],
    stops: ['1', '2', '3'].map(id => ({ id, name: id })),
    patterns: [
      { id: 'A', routeId: 'a', stopIds: ['1', '2', '3'] }, { id: 'B', routeId: 'b', stopIds: ['1', '3'] },
      { id: 'C', routeId: 'c', stopIds: ['3', '1'] }, { id: 'D', routeId: 'd', stopIds: ['2', '3'] },
    ],
  } as unknown as Dataset;
  it('names every line that runs from the first stop to the second, by number', () => {
    expect(tripLines(ds, [], '1', '3')).toEqual(['163', '165']);
    expect(tripLines(ds, [], '3', '1')).toEqual(['165']);
    expect(tripLines(ds, ['b'], '1', '3')).toEqual(['163']);
    expect(tripLines(ds, [], '3', '2')).toEqual([]);
  });
});
