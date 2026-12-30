import type { carStrings } from './carStrings';
import type { Lang } from './i18n';

/** Port Authority's own page for people, with the minutes at every crossing under "Crossing Times". */
const CROSSING_TIMES = 'https://www.panynj.gov/bridges-tunnels/en/index.html';

/** Where the crossing minutes come from, one tap away (Jeff, Dec 30, 2026). */
export const CrossingSource = ({ s }: { s: (typeof carStrings)[Lang] }) => <a className="car-source" href={CROSSING_TIMES} target="_blank" rel="noreferrer">
  <strong>{s.source}</strong><span className="car-usual">{s.sourceNote}<span aria-hidden="true"> ›</span></span><span className="sr-only"> ({s.sourceTab})</span></a>;
