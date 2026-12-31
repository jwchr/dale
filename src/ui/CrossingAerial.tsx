import { useEffect, useState } from 'react';
import type { DriveDirection } from '../domain/crossingForecast';

interface Stretch { runs: { pace: 'jammed' | 'slow' | 'moving'; d: string }[]; slowest: { mph: number; x: number; y: number }; start: [number, number]; end: [number, number]; miles: number }
const WIDE = 1060, HIGH = 662;
const at = ([x, y]: readonly [number, number]) => ({ insetInlineStart: `${x / WIDE * 100}%`, insetBlockStart: `${y / HIGH * 100}%` });

/** ROUGH, for Jeff's look: the stretch of road the bridge's crossing time covers, from the air, colored by how fast it moves now. */
export function CrossingAerial({ api, direction, clock }: { api: string; direction: DriveDirection; clock: (at: number) => string }) {
  const [data, setData] = useState<({ at: number } & Record<DriveDirection, Stretch>) | null>(null);
  useEffect(() => { fetch(`${api}/v1/crossing-speeds`).then(r => r.json()).then(setData).catch(() => {}); }, [api]);
  const s = data?.[direction];
  if (!s) return null;
  const toNY = direction === 'ToNY';
  return <figure className="car-air">
    <figcaption><strong>What the crossing time covers</strong>
      <span>{toNY ? 'From where I-80 joins I-95, over the bridge and across Manhattan to the Harlem River.' : 'From the Bronx, across Manhattan and the bridge, to where I-80 leaves I-95.'} About {toNY ? 5 : 6} miles.</span></figcaption>
    <div className="car-air-box">
      <img src={`${import.meta.env.BASE_URL}car/gwb.jpg`} alt="" width={WIDE} height={HIGH} />
      <svg viewBox={`0 0 ${WIDE} ${HIGH}`} aria-hidden="true">
        {s.runs.map((run, i) => <path key={i} className="car-air-edge" d={run.d} />)}
        {s.runs.map((run, i) => <path key={i} className="car-air-road" data-pace={run.pace} d={run.d} />)}
      </svg>
      <i className="car-air-dot" style={at(s.start)} /><i className="car-air-dot" style={at(s.end)} />
      <b className="car-air-tag" data-side={toNY ? 'under-right' : 'under-left'} style={at(s.start)}>Clock starts</b>
      <b className="car-air-tag" data-side={toNY ? 'under-left' : 'under-right'} style={at(s.end)}>Clock stops</b>
      <span className="car-air-name" style={at([700, 405])}>GW Bridge</span>
      <span className="car-air-name" style={at([330, 58])}>I-95</span>
      <span className="car-air-name" style={at([48, 172])}>I-80</span>
    </div>
    <p className="car-air-key"><span data-pace="moving">Moving</span><span data-pace="slow">Slow, under 30 mph</span><span data-pace="jammed">Jammed, under 15</span></p>
    <p className="small muted">Traffic right now, {clock(data!.at)}. Slowest spot: {s.slowest.mph} mph.</p>
    <p className="small muted">Traffic © TomTom · Air photo: USGS</p>
  </figure>;
}
