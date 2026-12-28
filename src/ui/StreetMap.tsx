import { TransitLineMap } from './TransitLineMap';
// Shared lazy map/failure boundary for waiting and riding; map errors never take the tracker down.
import { Component, lazy, Suspense, use, useState, type ReactNode } from 'react';
import { OpenLiveMap } from './openLiveMap';
import type { RouteMapProps } from './RouteMap';
import type { Dataset } from '../domain/types';
import { liveApiUrl } from '../domain/liveBus';
import { useOtherBuses } from './useOtherBuses';
import { useMapRoads, useRouteGeometry } from './useRouteGeometry';
import { useRide, type Ride } from './useRide';
import { SmallBus } from './SmallBus';
const API = liveApiUrl(import.meta.env.VITE_LIVE_API_URL, import.meta.env.DEV);
const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
let preferredView: 'street' | 'transit' | 'line' = 'street';
const RouteMap = lazy(() => import('./RouteMap'));
class MapBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
export function StreetMap({ loadingText, fleet, ride, every, under, ...props }: Omit<RouteMapProps, 'path' | 'now' | 'roads' | 'others'> & { loadingText: string; /** The rider's own bus: keeps it moving along its road between reports. */ ride?: Ride; /** Offer the map of every bus and train under this one. Not on a ride's own screens, which stay on the ride. */ every?: boolean; /** Shown right under the map, above its notes. */ under?: ReactNode; /** Show the other reporting buses; `ownTrip` is the rider's own bus, never drawn twice. */ fleet?: { ds: Dataset; ownTrip?: string } }) {
  const other = useOtherBuses(fleet?.ds, fleet?.ownTrip), roads = useMapRoads(fleet?.ds, API);
  const openLiveMap = use(OpenLiveMap);
  const { path, drive, spot } = useRide(fleet?.ds, useRouteGeometry(fleet?.ds, API), ride);
  const bus = props.bus && (props.bus.stale || !drive ? props.bus : { ...props.bus, ...spot, drive });
  const [chosen, setView] = useState(preferredView), text = props.text, view = props.simple ? 'street' : chosen;
  return <div className="map-views">
    {!props.simple && <div className="choice-list" role="group" aria-label={text.views}>{(['street', 'transit', 'line'] as const).map(v => <button type="button" className="chip" key={v} aria-pressed={view === v} onClick={() => { preferredView = v; setView(v); }}>{text[v]}</button>)}</div>}
    {view === 'line' ? <TransitLineMap stops={props.stops} bus={props.bus} text={text} />
      : <MapBoundary fallback={<p className="warn small" role="note">{props.failedText}</p>}>
        <Suspense fallback={<p className="small">{loadingText}</p>}><RouteMap {...props} bus={bus} path={path} now={ride?.now} others={other?.buses} roads={roads} presentation={view} /></Suspense>
      </MapBoundary>}
    {under}
    {ride && !path && view !== 'line' && <p className="small muted">{text.straight}</p>}
    {other && view !== 'line' && <p className="small map-others"><SmallBus /> {text.others(other.buses.length, text.othersSource(other.source, other.buses.filter(b => b.via).length, other.buses.length), clock.format(other.newestAt))}</p>}
    {every && openLiveMap && <button type="button" className="map-every" onClick={openLiveMap}>{text.every}</button>}
  </div>;
}
