import { isNyTerminal } from '../domain/place';
import { boardingInfo } from '../domain/stopInfo';
import type { Dataset, Stop } from '../domain/types';
import { displayStopName, nyTerminalName, type Strings } from './i18n';
export function StopChoice({ ds, stop, stopIds = [stop.id], t, onPick, distance }: { ds: Dataset; stop: Stop; stopIds?: string[]; t: Strings; onPick: (s: Stop) => void; distance?: string }) {
  const members = stopIds.map(id => boardingInfo(ds, id, t.gateTurnpikeExpress));
  // In number order (166, 166T, 167Q, 177X, 186), not the order the schedule happens to list them.
  const routes = [...new Set(members.flatMap(info => info.routes))].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const destinations = [...new Set(members.flatMap(info => info.destinations))].map(s => isNyTerminal(s) ? t.commuteNewYork + ' · ' + nyTerminalName(s, t) : s);
  return <button type="button" className="stop-choice" onClick={() => onPick(stop)}>
    <strong>{displayStopName(stop, t)}</strong>
    <span className="stop-number">{stop.code ? t.selection.stopNumber(stop.code) : t.selection.numberUnknown}{distance && <> · {distance}</>}</span>
    <span className="stop-direction">{destinations.length ? <>{t.selection.towards}: {destinations.join(' / ')}</> : t.selection.noBoarding}</span>
    {routes.length > 0 && <span className="muted small">{routes.join(' · ')}</span>}
  </button>;
}
