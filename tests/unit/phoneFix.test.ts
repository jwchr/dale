import { describe, expect, it, vi } from 'vitest';
import { fixOnAppClock, receiveFix, watchPhoneFix, type ReceivedFix } from '../../src/ui/usePhoneFix';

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

const pos = (timestamp: number) => ({ timestamp, coords: { latitude: 40.8, longitude: -74.1, accuracy: 12 } as GeolocationCoordinates });

describe('phone fixes after the phone clock is set back (Codex review of #455)', () => {
  it('keeps a fix stamped ahead of a slow phone clock (satellite time) as a fresh one', () => {
    const wall = 1_800_000_000_000;
    expect(receiveFix(pos(wall + 5 * 60_000), wall, 1).ageMs).toBe(0); // satellite time on a phone 5 minutes slow
    expect(receiveFix(pos(wall + 1_000), wall, 1).ageMs).toBe(0); // a small skew between clocks is fine
    expect(receiveFix(pos(wall - 3_000), wall, 1).ageMs).toBe(3_000);
  });

  it('keeps a satellite-timed fix fresh on a fast phone once Dale knows the correction (Codex review of #455)', () => {
    const wall = 1_800_000_000_000, fast = -5 * 60_000; // the phone runs 5 minutes fast
    expect(receiveFix(pos(wall + fast + 1_000), wall, 1, fast).ageMs).toBe(0); // stamped on the right time
    expect(receiveFix(pos(wall - 2_000), wall, 1, 3 * 60_000).ageMs).toBe(2_000); // stamped on a slow phone's own clock
    expect(receiveFix(pos(wall - 9_000), wall, 1, fast).ageMs).toBe(9_000); // a cached fix on a fast phone's own clock keeps its age
  });

  it('ages a fix that arrived before the clock was learned with the correction learned later (CodeRabbit review of #455)', () => {
    const wall = 1_800_000_000_000, fast = -5 * 60_000; // the phone runs 5 minutes fast; Dale has not heard the Worker yet
    const fix = receiveFix(pos(wall + fast - 2_000), wall, 1_000); // a 2-second-old fix on satellite time
    expect(fix.ageMs).toBe(302_000); // all Dale can tell before the correction
    const now = wall + 1_000 + fast; // one second later, on the corrected clock
    expect(now - fixOnAppClock(fix, now, 2_000, fast, true).at).toBe(3_000);
    expect(now - fixOnAppClock(fix, now, 2_000, 0).at).toBe(303_000); // still the old reading while no correction is known
  });

  it('keeps a fix age read with a correction when the phone later fixes its own clock (Greptile review of #455)', () => {
    const wall = 1_800_000_000_000, fast = -5 * 60_000; // the phone runs 5 minutes fast and Dale already knows it
    const fix = receiveFix(pos(wall + fast - 2_000), wall, 1_000, fast, true); // a 2-second-old fix on satellite time
    expect(fix.ageMs).toBe(2_000);
    const now = wall + fast + 1_000; // one second later the phone sets itself right, so the correction is zero
    expect(now - fixOnAppClock(fix, now, 2_000, 0, true).at).toBe(3_000);
  });

  it('re-ages a fix read with a stale saved correction once the Worker sends the right one (Greptile review of #455)', () => {
    const wall = 1_800_000_000_000, saved = -60_000, fast = -5 * 60_000; // saved from an earlier visit; the phone is now 5 minutes fast
    const fix = receiveFix(pos(wall + fast - 2_000), wall, 1_000, saved); // a 2-second-old fix on satellite time
    expect(fix.ageMs).toBe(242_000); // all Dale can tell with the stale correction
    const now = wall + 1_000 + fast; // one second later the Worker answer sets the right correction
    expect(now - fixOnAppClock(fix, now, 2_000, fast, true).at).toBe(3_000);
  });

  it('never makes an old fix look new when a stale saved correction is replaced (Neon review of #455)', () => {
    const wall = 1_800_000_000_000, saved = -5 * 60_000; // saved from an earlier visit; the phone clock is right now
    const fix = receiveFix(pos(wall - 5 * 60_000), wall, 1_000, saved); // a cached fix 5 minutes old on the phone's own clock
    const now = wall + 1_000; // one second later the Worker says the phone is right (correction 0)
    expect(now - fixOnAppClock(fix, now, 2_000, 0, true).at).toBe(301_000);
  });

  it('keeps a confirmed fix age when the phone clock later jumps fast (Neon review of #455)', () => {
    const wall = 1_800_000_000_000, fast = -5 * 60_000;
    const fix = receiveFix(pos(wall - 5 * 60_000), wall, 1_000, 0, true); // 5 minutes old, read with a confirmed zero correction
    expect(fix.ageMs).toBe(300_000);
    const now = wall + 1_000; // the phone then runs 5 minutes fast and the Worker says so
    expect(now - fixOnAppClock(fix, now, 2_000, fast, true).at).toBe(301_000);
  });

  it('uses a quick rough position only until the exact one arrives, and not when the page comes back (Jeff, Dec 28, 2026)', () => {
    const quick: PositionCallback[] = [], exact: PositionCallback[] = [], seen: (number | undefined)[] = [], listeners: (() => void)[] = [];
    const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: (_: string, f: () => void) => { listeners.push(f); }, removeEventListener: () => {} };
    const geo = {
      getCurrentPosition: (ok: PositionCallback, _bad?: PositionErrorCallback | null, opts?: PositionOptions) => { expect(opts?.enableHighAccuracy).toBe(false); quick.push(ok); },
      watchPosition: (ok: PositionCallback) => exact.push(ok), clearWatch: () => {},
    };
    const at = (accuracy: number) => ({ timestamp: Date.now(), coords: { latitude: 40.8, longitude: -74.1, accuracy } }) as GeolocationPosition;
    const stop = watchPhoneFix(geo as never, doc as never, fix => { if (fix) seen.push(fix.accuracyM); }, () => {}, true);
    expect(quick).toHaveLength(1);
    quick[0]!(at(900));
    exact[0]!(at(8));
    quick[0]!(at(900)); // a late rough answer never replaces the exact one
    expect(seen).toEqual([900, 8]);
    doc.visibilityState = 'hidden'; listeners.forEach(f => f());
    doc.visibilityState = 'visible'; listeners.forEach(f => f());
    expect(quick).toHaveLength(1);
    stop();
    // A screen that takes one look (Charge) never settles for the rough one.
    doc.visibilityState = 'visible';
    watchPhoneFix(geo as never, doc as never, () => {}, () => {})();
    expect(quick).toHaveLength(1);
  });

  it('starts a new watch with no cached fix when the page comes back, and ignores the old watch', () => {
    const watches: { ok: PositionCallback; opts?: PositionOptions }[] = [];
    const geo = { watchPosition: vi.fn((ok: PositionCallback, _e?: PositionErrorCallback | null, opts?: PositionOptions) => watches.push({ ok, opts }) - 1), clearWatch: vi.fn() };
    let handler: () => void = () => {};
    const doc = { visibilityState: 'visible' as DocumentVisibilityState, addEventListener: (_: string, h: () => void) => { handler = h; }, removeEventListener: vi.fn() };
    const got: (ReceivedFix | undefined)[] = [];
    const stop = watchPhoneFix(geo, doc as unknown as Document, (f) => got.push(f), () => {});
    expect(watches[0]!.opts?.maximumAge).toBe(10_000);
    doc.visibilityState = 'hidden'; handler();
    expect(got).toEqual([undefined]);
    expect(geo.clearWatch).toHaveBeenCalledExactlyOnceWith(0);
    expect(watches).toHaveLength(1);
    doc.visibilityState = 'visible'; handler();
    expect(watches[1]!.opts?.maximumAge).toBe(0);
    watches[0]!.ok(pos(Date.now()) as GeolocationPosition); // queued by the old watch
    expect(got).toHaveLength(1);
    watches[1]!.ok(pos(Date.now()) as GeolocationPosition);
    expect(got).toHaveLength(2);
    stop();
    expect(geo.clearWatch).toHaveBeenLastCalledWith(1);
  });
});
