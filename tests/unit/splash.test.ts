import { describe, expect, it } from 'vitest';
import { parseSplashFlags, pickMascot } from '../../src/domain/splash';

describe('opening splash mascot choice', () => {
  it('always picks the other mascot when the previous pick is known', () => {
    for (let i = 0; i < 1000; i++) {
      expect(pickMascot('1', i / 1000)).toBe(2);
      expect(pickMascot('2', i / 1000)).toBe(1);
    }
  });

  it.each([null, '', '3', '01', 'old-mascot'])('can pick either mascot for last value %j', (last) => {
    expect(pickMascot(last, 0)).toBe(1);
    expect(pickMascot(last, 0.499)).toBe(1);
    expect(pickMascot(last, 0.5)).toBe(2);
    expect(pickMascot(last, 0.999)).toBe(2);
  });
});

describe('opening splash URL flags', () => {
  it('shows by default for riders and skips automated browsers', () => {
    expect(parseSplashFlags('', false)).toEqual({ show: true });
    expect(parseSplashFlags('', true)).toEqual({ show: false });
    expect(parseSplashFlags('?splash=0&mascot=1', true)).toEqual({ show: false });
    expect(parseSplashFlags('?mascot=2', false)).toEqual({ show: true });
  });

  it('allows automation to opt in, with or without a mascot override', () => {
    expect(parseSplashFlags('?splash=1', true)).toEqual({ show: true });
    expect(parseSplashFlags('?splash=1&mascot=1', true)).toEqual({ show: true, mascot: 1 });
    expect(parseSplashFlags('?now=fixture&splash=1&mascot=2', true)).toEqual({ show: true, mascot: 2 });
    expect(parseSplashFlags('?splash=1&mascot=1', false)).toEqual({ show: true, mascot: 1 });
  });

  it.each(['', '0', '3', '-1', '02', '1.0', 'bus'])('ignores invalid mascot override %j', (value) => {
    expect(parseSplashFlags(`?splash=1&mascot=${value}`, true)).toEqual({ show: true });
  });
});
