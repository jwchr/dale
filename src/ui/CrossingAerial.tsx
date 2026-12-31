import { useEffect, useState } from 'react';

interface Side { runs: { k: number; d: string }[]; cells: [step: number, mph: number][]; miles: number; now: number; usual: number; slow: { mph: number; at: number } }
type Point = [number, number];
interface Answer { at: number; W: number; H: number; express: Side; local: Side; places: Record<'parkway' | 'i95' | 'bridge' | 'end' | 'hack' | 'ft', Point> }
const TICKS = [['Parkway', 0], ['I-95', .54], ['Bridge', .87]] as const;

function Lanes({ title, lanes }: { title: string; lanes: [string, 'upper' | 'lower' | 'other' | 'both'][] }) {
  return <div className="road-lanes"><strong>{title}</strong>
    <ol role="list" style={{ gridTemplateColumns: `repeat(${lanes.length}, minmax(0, 1fr))` }}>{lanes.map(([to, kind], i) => <li key={i} data-kind={kind}><span aria-hidden="true">↑</span>{to}</li>)}</ol></div>;
}

/** ROUGH, for Jeff's look: the road to the bridge from the air, both sides of it by live speed, and which lane goes where. */
export function RoadAhead({ api, clock }: { api: string; clock: (at: number) => string }) {
  const [data, setData] = useState<Answer | null>(null);
  useEffect(() => { fetch(`${api}/v1/road-ahead`).then(r => r.json()).then(setData).catch(() => {}); }, [api]);
  if (!data) return null;
  const { W, H, places } = data, at = ([x, y]: Point) => ({ insetInlineStart: `${x / W * 100}%`, insetBlockStart: `${y / H * 100}%` });
  const sides = [['local', 'Local', 'Right lanes, lower level'], ['express', 'Express', 'Left lanes, upper level']] as const;
  const ratio = data.local.now / data.local.usual;
  const verdict = ratio < .7 ? 'Much lighter than usual' : ratio < .9 ? 'Lighter than usual' : ratio <= 1.15 ? 'About the usual' : ratio <= 1.5 ? 'Worse than usual' : 'Much worse than usual';
  return <section className="dash-panel road-ahead">
    <h2 className="car-title">The road into the city</h2>
    <p className="road-verdict" data-good={ratio < 1.15}>{verdict}</p>
    <p className="small muted">I-80 at the Parkway, over the bridge, to the Harlem River</p>
    <div className="road-sides">{sides.map(([id, name, lanes]) => <div key={id} data-pick={id === 'local'}><strong>{name}</strong><span>{lanes}</span>
      <b className="car-min">{data[id].now}<small> min</small></b><span>Usually {data[id].usual}</span></div>)}</div>
    <div className="road-photo">
      <img src={`${import.meta.env.BASE_URL}car/road.jpg`} alt="" width={W} height={H} />
      <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">{sides.flatMap(([id]) => [
        ...data[id].runs.map((run, i) => <path key={`${id}e${i}`} className="road-edge" d={run.d} />), ...data[id].runs.map((run, i) => <path key={id + i} data-step={run.k} d={run.d} />)])}</svg>
      {([['parkway', 'Parkway', 'below'], ['hack', 'Hackensack', 'below'], ['i95', 'I-95', 'above'], ['ft', 'Fort Lee', 'left'], ['bridge', 'GW Bridge', 'above']] as const).map(([id, name, side]) =>
        <span key={id} className="road-name" data-side={side} style={at(places[id])}>{name}</span>)}
    </div>
    <div className="road-strip">{sides.map(([id, name]) => <div key={id} className="road-row"><span>{name}</span>
      <div className="road-bar">{data[id].cells.map(([step], i) => <i key={i} data-step={step} />)}</div></div>)}
      <div className="road-row"><span /><div className="road-ticks">{TICKS.map(([name, where]) => <span key={name} style={{ insetInlineStart: `${where * 100}%` }}>{name}</span>)}</div></div>
      <div className="road-row"><span /><div className="road-clock"><span>Port Authority’s crossing time</span></div></div>
    </div>
    <p className="road-key"><span data-step="0">Under 10 mph</span><span data-step="1">10s</span><span data-step="2">20s</span><span data-step="3">30s</span><span data-step="4">40 and up</span></p>
    <p className="small">Slowest: {data.local.slow.mph} mph on the local side, in Manhattan.</p>
    <p className="road-none">No crashes or delays posted right now.</p>
    <h3 className="road-h">Which lane</h3>
    <Lanes title="I-80, right after the Parkway" lanes={[['Express', 'upper'], ['Express', 'upper'], ['Local', 'lower'], ['Local', 'lower']]} />
    <Lanes title="Fort Lee, on the local side: stay out of the left lane" lanes={[['Upper level', 'upper'], ['Either', 'both'], ['Lower level', 'lower'], ['Lower level', 'lower']]} />
    <p className="small muted">Live speeds at {clock(data.at)} © TomTom · Lanes © OpenStreetMap · Air photo: USGS</p>
  </section>;
}
