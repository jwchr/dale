export const SPLASH_LAST_KEY = 'dale.splash.last';

export type Mascot = 1 | 2;

function mascotFrom(value: string | null): Mascot | undefined {
  if (value === '1') return 1;
  if (value === '2') return 2;
}

export function pickMascot(last: string | null, random: number): Mascot {
  const previous = mascotFrom(last);
  if (previous) return previous === 1 ? 2 : 1;
  return random < 0.5 ? 1 : 2;
}

export function parseSplashFlags(search: string, webdriver: boolean): { show: boolean; mascot?: Mascot } {
  const params = new URLSearchParams(search);
  const forced = params.get('splash') === '1';
  return { show: forced || !webdriver, mascot: forced ? mascotFrom(params.get('mascot')) : undefined };
}
