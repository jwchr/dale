import { describe, expect, it } from 'vitest';
import { versionPill } from '../../src/ui/versionPill';

describe('versionPill', () => {
  const tz = 'America/New_York';
  it('shows the version and the 24-hour update time in New York', () => {
    expect(versionPill('en', tz, '2026-12-02T22:42:00Z', '0.3.512')).toBe('v0.3.512 (12/2 17:42)');
    expect(versionPill('es', tz, '2026-12-02T22:42:00Z', '0.3.512')).toBe('v0.3.512 (2/12 17:42)');
  });
  it('keeps two-digit hours after midnight and uses the New York date', () => {
    expect(versionPill('en', tz, '2026-12-03T04:05:00Z', '1.0.0')).toBe('v1.0.0 (12/2 23:05)');
    expect(versionPill('en', tz, '2026-12-03T05:07:00Z', '1.0.0')).toBe('v1.0.0 (12/3 00:07)');
  });
  it('shows only the version when the build time is unknown', () => {
    expect(versionPill('en', tz, 'not a date', '1.0.0')).toBe('v1.0.0');
  });
});
