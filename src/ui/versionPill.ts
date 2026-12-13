import type { Lang } from './i18n';
import { formatTime12 } from '../domain/time';

/** Dec 5, 2026 version stamp rule: show the version, local weekday and date, and 12-hour build time. */
export function versionPill(lang: Lang, tz: string, builtAt: string = __DALE_BUILT_AT__, version: string = __DALE_VERSION__): string {
  return versionParts(lang, tz, builtAt, version).join(' · ');
}

/** The stamp's pieces (version, day, time), so every style shows the same stamp and can keep each piece on one line. */
export function versionParts(lang: Lang, tz: string, builtAt: string = __DALE_BUILT_AT__, version: string = __DALE_VERSION__): string[] {
  const built = Date.parse(builtAt);
  if (!Number.isFinite(built)) return [`v${version}`];
  const date = new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', {
    timeZone: tz,
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  }).format(built);
  const clock = formatTime12(built, tz, lang);
  // Some browsers join the Spanish initials as "p.m."; use normal spaces in the stamp.
  const time = lang === 'es' ? clock.replace(/([ap]\.)m\.$/, '$1 m.') : clock.replace(' ', '').toLowerCase();
  return [`v${version}`, date, time];
}
