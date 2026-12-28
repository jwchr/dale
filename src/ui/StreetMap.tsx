import { TransitLineMap } from './TransitLineMap';
// Shared lazy map/failure boundary for waiting and riding; map errors never take the tracker down.
import { Component, lazy, Suspense, useState, type ReactNode } from 'react';
import type { RouteMapProps } from './RouteMap';
import type { Dataset } from '../domain/types';
import { liveApiUrl } from '../domain/liveBus';
import { useOtherBuses } from './useOtherBuses';
import { useMapRoads } from './useRouteGeometry';
const API = liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV);
const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
let preferredView: 'street' | 'transit' | 'line' = 'street';
const RouteMap = lazy(() => import('./RouteMap'));
class MapBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
export function StreetMap({ loadingText, fleet, under, ...props }: RouteMapProps & { loadingText: string; /** Shown right under the map, above its notes. */ under?: ReactNode; /** Show the other reporting buses; `ownTrip` is the rider's own bus, never drawn twice. */ fleet?: { ds: Dataset; ownTrip?: string } }) {
  const other = useOtherBuses(fleet?.ds, fleet?.ownTrip), roads = useMapRoads(fleet?.ds, API);
  const [chosen, setView] = useState(preferredView), text = props.text, view = props.simple ? 'street' : chosen;
  return <div className="map-views">
    {!props.simple && <div className="choice-list" role="group" aria-label={text.views}>{(['street', 'transit', 'line'] as const).map(v => <button type="button" className="chip" key={v} aria-pressed={view === v} onClick={() => { preferredView = v; setView(v); }}>{text[v]}</button>)}</div>}
    {view === 'line' ? <TransitLineMap stops={props.stops} bus={props.bus} text={text} />
      : <MapBoundary fallback={<p className="warn small" role="note">{props.failedText}</p>}>
        <Suspense fallback={<p className="small">{loadingText}</p>}><RouteMap {...props} others={other?.buses} roads={roads} presentation={view} /></Suspense>
      </MapBoundary>}
    {under}
    {other && view !== 'line' && <p className="small map-others">{text.others(other.buses.length, text.othersSource(other.source, other.buses.filter(b => b.via).length, other.buses.length), clock.format(other.newestAt))}</p>}
  </div>;
}
