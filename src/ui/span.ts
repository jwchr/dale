/** A length of time in the largest whole unit a rider reads at a glance: 45 min, 4 hr, 2 days (never "282 min"). */
const span = (hour: string, day: string, days: string) => (minutes: number) => minutes < 60 ? `${minutes} min`
  : minutes < 1440 ? `${Math.floor(minutes / 60)} ${hour}` : `${Math.floor(minutes / 1440)} ${minutes < 2880 ? day : days}`;
export const spanEn = span('hr', 'day', 'days');
export const spanEs = span('h', 'día', 'días');
/** The same, kept on one line. */
export const spanEnNb = (minutes: number) => spanEn(minutes).replace(' ', '\u00a0');
export const spanEsNb = (minutes: number) => spanEs(minutes).replace(' ', '\u00a0');
