// Household-chosen nearby lines that serve Port Authority. The schedule, history, estimates, cities and
// towns share this list, including lettered variants and variants split by headsign.
export const CORRIDOR_LINES: readonly string[] = ['127', '144', '151', '155', '157', '158', '159', '160', '161', '162', '163', '164', '165', '166', '167', '168'];
const LINE = new RegExp(`^(${CORRIDOR_LINES.join('|')})[A-Z]*$`);
/** True for a route short name on one of the covered lines, lettered variants included. */
export function onCorridorLine(shortName: unknown): boolean { return typeof shortName === 'string' && LINE.test(shortName); }
/** The base line number ("165" for "165T"), or undefined off the corridor. */
export function corridorLine(shortName: unknown): string | undefined {
  return typeof shortName === 'string' ? LINE.exec(shortName)?.[1] : undefined;
}
