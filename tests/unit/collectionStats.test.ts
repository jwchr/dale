import { describe, expect, it } from 'vitest';
import { FRESH_MS, formatBytes, hourlyPace, isFresh, parseCollection } from '../../src/domain/collectionStats';

// Made-up numbers in the shape of the Worker's public /v1/collection answer.
const body = () => ({
  collection: {
    startedAt: 1_000_000,
    archive: { reservedBytes: 18_500_000_000 },
    rawArchive: {
      hoursUTC: [
        { hour: '2026-12-03T14', feeds: { old: { count: 1, rawBytes: 1, gzipBytes: 1 } } },
        { hour: '2026-12-03T15', feeds: { getVehiclePositions: { count: 40, rawBytes: 9_000_000, gzipBytes: 3_000_000 }, broken: { count: 'x' } } },
      ],
      records: { getVehiclePositions: { at: 5_000, records: 512 }, getAlerts: { at: 7_000, records: 151 }, bad: { at: null, records: 3 } },
    },
  },
});

describe('parseCollection', () => {
  it('reads the newest hour, the total and each feed count with its save time', () => {
    const s = parseCollection(body())!;
    expect(s.hour).toBe('2026-12-03T15');
    expect(s.totalBytes).toBe(18_500_000_000);
    expect(s.feeds).toEqual({ getVehiclePositions: { count: 40, rawBytes: 9_000_000, gzipBytes: 3_000_000 } });
    expect(s.records).toEqual({ getVehiclePositions: { at: 5_000, records: 512 }, getAlerts: { at: 7_000, records: 151 } });
  });

  it('reads how much was saved lately, and nothing from a Worker that does not count it or sends a broken count', () => {
    const b = body() as { collection: { archive: Record<string, unknown> } }, one = { bytes: 5, since: 7 };
    expect(parseCollection(b)!.saved).toBeNull();
    b.collection.archive.saved = { day: one, week: one, month: one, other: 1 };
    expect(parseCollection(b)!.saved).toEqual({ day: one, week: one, month: one });
    b.collection.archive.saved = { day: one, week: one, month: { bytes: -1, since: 7 } };
    expect(parseCollection(b)!.saved).toBeNull();
    b.collection.archive.saved = { day: { bytes: 5, since: 1e20 }, week: one, month: one }; // no date can show that moment
    expect(parseCollection(b)!.saved).toBeNull();
  });

  it("reads the Worker's own feed checks and warnings; an unknown status is 'other', never dropped (Neon on #391)", () => {
    const b = body() as { collection: Record<string, unknown> };
    b.collection.dataChecks = { at: 9_000, feeds: { getAlerts: 'ok', getTripUpdates: 'no-answer', odd: 'maybe', n: 3 }, flags: ['river-line-low', 'feed-empty:getAlerts', 4] };
    const s = parseCollection(b)!;
    expect(s.checks).toEqual({ getAlerts: 'ok', getTripUpdates: 'no-answer', odd: 'other' });
    expect(s.checkedAt).toBe(9_000);
    expect(s.flags).toEqual(['river-line-low']);
  });

  it('shows no checks, not a guess, when the Worker sent none', () => {
    const s = parseCollection(body())!;
    expect(s.checks).toEqual({});
    expect(s.checkedAt).toBeNull();
    expect(s.flags).toEqual([]);
  });

  it('returns null instead of guessing when the answer is missing or malformed', () => {
    expect(parseCollection(null)).toBeNull();
    expect(parseCollection({})).toBeNull();
    const noHours = body(); noHours.collection.rawArchive.hoursUTC = [];
    expect(parseCollection(noHours)).toBeNull();
    const noTotal = body() as { collection: { archive: { reservedBytes?: unknown } } };
    noTotal.collection.archive.reservedBytes = -1;
    expect(parseCollection(noTotal)).toBeNull();
  });
});

describe('sizes and pace', () => {
  it('formats decimal sizes', () => {
    expect(formatBytes(999_499)).toBe('999 KB');
    expect(formatBytes(999_500)).toBe('1 MB');
    expect(formatBytes(999_499_999)).toBe('999 MB');
    expect(formatBytes(999_500_000)).toBe('1.0 GB');
    expect(formatBytes(999_950_000_000)).toBe('1.0 TB');
    expect(formatBytes(18_500_000_000)).toBe('18.5 GB');
    expect(formatBytes(2_400_000)).toBe('2 MB');
    expect(formatBytes(10)).toBe('1 KB');
    expect(formatBytes(0)).toBe('0 KB'); // a measured zero is not rounded up to 1 KB
    expect(formatBytes(1.2e12)).toBe('1.2 TB');
  });

  it('scales the bytes saved so far this hour to a full hour, measured at the moment the answer was read', () => {
    const quarterPast = Date.UTC(2026, 11, 3, 15, 15, 0);
    expect(hourlyPace(1_000, '2026-12-03T15', quarterPast)).toBe(4_000);
    expect(hourlyPace(1_000, '2026-12-03T15', Date.UTC(2026, 11, 3, 15, 0, 0))).toBe(60_000); // first minute counts as one minute
  });

  it('gives no pace when the Worker\'s newest hour is not the current hour (paused or stale ledger)', () => {
    expect(hourlyPace(1_000, '2026-12-03T14', Date.UTC(2026, 11, 3, 15, 15, 0))).toBeNull();
    expect(hourlyPace(1_000, '2026-12-02T15', Date.UTC(2026, 11, 3, 15, 15, 0))).toBeNull();
  });

  it('treats a feed count as current only when it was saved within 5 minutes of reading', () => {
    const t = Date.UTC(2026, 11, 3, 15, 15, 0);
    expect(isFresh(t - 30_000, t)).toBe(true);
    expect(isFresh(t - FRESH_MS, t)).toBe(true);
    expect(isFresh(t - FRESH_MS - 1, t)).toBe(false);
  });
});
