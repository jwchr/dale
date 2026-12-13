import { describe, expect, it } from 'vitest';
import { versionPill } from '../../src/ui/versionPill';

describe('versionPill', () => {
  const tz = 'America/New_York';
  it('spells out the weekday and month in English and uses a compact 12-hour clock', () => {
    expect(versionPill('en', tz, '2026-12-02T22:42:00Z', '0.3.512')).toBe('v0.3.512 · Wednesday, December 2 · 5:42pm');
  });
  it('shows the Spanish weekday, date order and 12-hour clock', () => {
    expect(versionPill('es', tz, '2026-12-02T22:42:00Z', '0.3.512')).toBe('v0.3.512 · miércoles, 2 de diciembre · 5:42 p. m.');
  });
  it('shows the previous day when the build is after midnight UTC but still Wednesday in New York', () => {
    const builtAt = '2026-12-03T03:10:00Z';
    expect(versionPill('en', tz, builtAt, '1.0.0')).toBe('v1.0.0 · Wednesday, December 2 · 10:10pm');
    expect(versionPill('en', 'UTC', builtAt, '1.0.0')).toBe('v1.0.0 · Thursday, December 3 · 3:10am');
  });
  it('shows a morning hour without a leading zero', () => {
    expect(versionPill('en', tz, '2026-12-03T10:07:00Z', '1.0.0')).toBe('v1.0.0 · Thursday, December 3 · 5:07am');
  });
  it('shows noon as 12:00pm', () => {
    expect(versionPill('en', tz, '2026-12-03T17:00:00Z', '1.0.0')).toBe('v1.0.0 · Thursday, December 3 · 12:00pm');
  });
  it('shows only the version when the build time is unknown', () => {
    expect(versionPill('en', tz, 'not a date', '1.0.0')).toBe('v1.0.0');
  });
});
