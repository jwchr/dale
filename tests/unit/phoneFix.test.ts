import { describe, expect, it } from 'vitest';
import { fixOnAppClock } from '../../src/ui/usePhoneFix';

describe('phone fix age on the app clock (Codex and Greptile reviews of #455)', () => {
  const fix = { lat: 40.8, lon: -74.1, accuracyM: 12, ageMs: 2000, receivedMono: 50_000 };
  it('keeps its real age when the phone fixes its own clock under a 5-minute correction', () => {
    // 2 seconds after it arrived, Dale's clock reads the same real time whatever the phone clock did.
    const now = 1_800_000_000_000;
    expect(now - fixOnAppClock(fix, now, 52_000).at).toBe(4000);
  });
  it('moves with a clock correction, back or forward: same real age on the corrected clock', () => {
    const before = 1_800_000_000_000;
    for (const after of [before + 5 * 60_000, before - 3 * 60_000]) expect(after - fixOnAppClock(fix, after, 52_000).at).toBe(4000);
    expect(before - fixOnAppClock(fix, before, 52_000).at).toBe(4000);
  });
  it('a fix from before a steady-clock reset never looks newer than its age on arrival', () => {
    const now = 1_800_000_000_000;
    expect(now - fixOnAppClock(fix, now, 10_000).at).toBe(2000);
  });
});
