// The bus lines Dale covers (Jeff, Dec 1, 2026: "all those buses that we found that come sort of close to us ...
// let's enable them in the app"). One home for the list: schedule build, history, estimates, cities and towns all
// read it. Every lettered variant of a line (165T, 163S, a headsign-split 166X) belongs to it.
export const CORRIDOR_LINES: readonly string[] = ['127', '158', '159', '160', '161', '163', '164', '165', '166', '167', '168'];
const LINE = new RegExp(`^(${CORRIDOR_LINES.join('|')})[A-Z]*$`);
/** True for a route short name on one of the covered lines, lettered variants included. */
export function onCorridorLine(shortName: unknown): boolean { return typeof shortName === 'string' && LINE.test(shortName); }
/** The base line number ("165" for "165T"), or undefined off the corridor. */
export function corridorLine(shortName: unknown): string | undefined {
  return typeof shortName === 'string' ? LINE.exec(shortName)?.[1] : undefined;
}
