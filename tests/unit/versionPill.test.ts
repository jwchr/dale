import { describe, expect, it } from 'vitest';
import { versionPill } from '../../src/ui/versionPill';

// Version stamp rule (Jeff, Dec 17, 2026): version, then the Eastern build date and 24-hour time as YYMMDD HHMM.
describe('versionPill', () => {
  const tz = 'America/New_York';
  it('shows the build date and 24-hour time as plain numbers', () => {
    expect(versionPill(tz, '2026-12-17T21:16:00Z', '0.3.1196')).toBe('v0.3.1196 · 261217 1616');
  });
  it('uses the New York date when the build is after midnight UTC but still the evening before', () => {
    const builtAt = '2026-12-03T03:10:00Z';
    expect(versionPill(tz, builtAt, '1.0.0')).toBe('v1.0.0 · 261202 2210');
    expect(versionPill('UTC', builtAt, '1.0.0')).toBe('v1.0.0 · 261203 0310');
  });
  it('keeps leading zeros on the month, day, hour and minute', () => {
    expect(versionPill(tz, '2027-01-05T05:07:00Z', '1.0.0')).toBe('v1.0.0 · 270105 0007');
  });
  it('shows midnight as 00, never 24, and noon as 12', () => {
    expect(versionPill(tz, '2026-12-04T05:00:00Z', '1.0.0')).toBe('v1.0.0 · 261204 0000');
    expect(versionPill(tz, '2026-12-03T17:00:00Z', '1.0.0')).toBe('v1.0.0 · 261203 1200');
  });
  it('follows daylight saving time in New York', () => {
    expect(versionPill(tz, '2026-07-04T16:30:00Z', '1.0.0')).toBe('v1.0.0 · 260704 1230');
  });
  it('shows only the version when the build time is unknown', () => {
    expect(versionPill(tz, 'not a date', '1.0.0')).toBe('v1.0.0');
  });
});
