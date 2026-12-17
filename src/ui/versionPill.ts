/**
 * Version stamp rule (Dec 5, 2026; numbers only since Dec 17, 2026): the version, then the build's Eastern date and
 * 24-hour time as plain numbers, YYMMDD HHMM, like "v0.3.1196 · 261217 1616". The same in English and Spanish, so it
 * never reads like today's date written out.
 */
export function versionPill(tz: string, builtAt: string = __DALE_BUILT_AT__, version: string = __DALE_VERSION__): string {
  return versionParts(tz, builtAt, version).join(' · ');
}

/** The stamp's pieces (version, then build date and time), so every style shows the same stamp. */
export function versionParts(tz: string, builtAt: string = __DALE_BUILT_AT__, version: string = __DALE_VERSION__): string[] {
  const built = Date.parse(builtAt);
  if (!Number.isFinite(built)) return [`v${version}`];
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(built);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return [`v${version}`, `${get('year')}${get('month')}${get('day')} ${get('hour')}${get('minute')}`];
}
