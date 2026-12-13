import { describe, expect, it } from 'vitest';
import { fixOnAppClock } from '../../src/ui/usePhoneFix';

describe('phone fix age on the app clock (Codex and Greptile reviews of #455)', () => {
  const fix = { lat: 40.8, lon: -74.1, accuracyM: 12, ageMs: 2000, receivedMono: 50_000, receivedWall: 1_700_000_000_000 };
  const wall = (ms: number) => fix.receivedWall + ms;
  it('keeps its real age when the phone fixes its own clock under a 5-minute correction', () => {
    // 2 seconds after it arrived, Dale's clock reads the same real time whatever the phone clock did.
    const now = 1_800_000_000_000;
    expect(now - fixOnAppClock(fix, now, 52_000, wall(2000 - 5 * 60_000)).at).toBe(4000);
  });
  it('moves with a clock correction: same real age on the corrected clock', () => {
    const before = 1_800_000_000_000, after = before + 5 * 60_000; // a correction moves Dale's clock 5 minutes
    expect(after - fixOnAppClock(fix, after, 52_000, wall(2000)).at).toBe(4000);
    expect(before - fixOnAppClock(fix, before, 52_000, wall(2000)).at).toBe(4000);
  });
  it('a phone that slept 10 minutes does not show its old fix as fresh (steady clock paused, WebKit bug 225610)', () => {
    const now = 1_800_000_000_000;
    expect(now - fixOnAppClock(fix, now, 52_000, wall(10 * 60_000)).at).toBe(2000 + 10 * 60_000);
  });
});
