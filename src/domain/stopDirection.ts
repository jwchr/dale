/**
 * Printed-timetable stop names end with the way the bus is going, "(to New York)" or "(to Westwood)".
 * Riders see it in their language ("(hacia Nueva York)" in Spanish); places that show only the stop drop it.
 */
const DIRECTION = /\s*\((?:to|hacia) [^)]*\)$/i;

/** The stop name without its trailing direction, never touching place names or other parentheses. */
export const stripStopDirection = (name: string): string => name.replace(DIRECTION, '');

/** Rewrite the dataset's English "(to Place)" ending with `toward`, which returns the localized ending. */
export const localizeStopDirection = (name: string, toward: (place: string) => string): string =>
  name.replace(/\s*\(to ([^)]+)\)$/i, (_match, place: string) => ` ${toward(place)}`);
