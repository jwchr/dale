import { describe, expect, it } from 'vitest';
import { parseSplashFlags } from '../../src/domain/splash';

describe('opening splash URL flags', () => {
  it('shows by default for riders and skips automated browsers', () => {
    expect(parseSplashFlags('', false)).toEqual({ show: true });
    expect(parseSplashFlags('', true)).toEqual({ show: false });
    expect(parseSplashFlags('?splash=0', false)).toEqual({ show: true });
    expect(parseSplashFlags('?splash=0', true)).toEqual({ show: false });
  });

  it.each([false, true])('allows an explicit opt-in with webdriver=%j', (webdriver) => {
    expect(parseSplashFlags('?splash=1', webdriver)).toEqual({ show: true });
    expect(parseSplashFlags('?now=fixture&splash=1', webdriver)).toEqual({ show: true });
  });

  it.each(['', '0', '2', 'true', '01', '1.0'])('does not force automation for splash=%j', (value) => {
    expect(parseSplashFlags(`?splash=${value}`, true)).toEqual({ show: false });
  });

  it.each(['1', '2', 'bus'])('ignores the retired mascot flag %j', (value) => {
    expect(parseSplashFlags(`?mascot=${value}`, true)).toEqual({ show: false });
    expect(parseSplashFlags(`?mascot=${value}`, false)).toEqual({ show: true });
    expect(parseSplashFlags(`?splash=1&mascot=${value}`, true)).toEqual({ show: true });
  });
});
