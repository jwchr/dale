import type { ReactNode } from 'react';
import type { DriveReport } from '../domain/driving';
import { minutesOf, onPhoto, PHOTO, placeShare, ROAD_AHEAD_MAX_AGE_MS, ROAD_PLACES, ROAD_SIDES, roadCells, roadRuns, roadVerdict, slowestSpot, type RoadAheadAnswer, type RoadPlace, type RoadSide } from '../domain/roadAhead';
import { formatTime12 } from '../domain/time';
import { carStrings } from './carStrings';
import type { Lang } from './i18n';

const at = (spot: [number, number]) => { const [x, y] = onPhoto(spot); return { left: `${x / PHOTO.width * 100}%`, top: `${y / PHOTO.height * 100}%` }; };
/** Which side of the road each name stands on, so that none covers another. */
const NAMES: [RoadPlace, 'below' | 'above' | 'left'][] = [['parkway', 'below'], ['hackensack', 'below'], ['i95', 'above'], ['fortLee', 'left'], ['bridge', 'above']];

/**
 * The drive into the city from the air (Jeff, Dec 31, 2026): how both roadways move, against the usual, what is in the way and which lane to be in.
 * The local is the pick ("you never want to be on the Express. That's where all the tractor trailers go"), unless its level or its road is closed.
 * With no word on a level (`known`) it shows the traffic and picks nothing.
 */
export function RoadAhead({ data, looking, lang, now, shut = { local: false, express: false }, known, pins, children }: { data: RoadAheadAnswer | null | undefined; looking: boolean; lang: Lang; now: number; shut?: Record<RoadSide, boolean>; known: boolean; pins: DriveReport[]; children?: ReactNode }) {
  const c = carStrings[lang], s = c.road, live = data && now - data.at < ROAD_AHEAD_MAX_AGE_MS ? data : undefined;
  const closed = { local: shut.local || live?.local === 'closed', express: shut.express || live?.express === 'closed' };
  const pick: RoadSide = closed.local ? 'express' : 'local', open = known && !closed[pick];
  const legsOf = (side: RoadSide) => { const legs = live?.[side]; return closed[side] || !Array.isArray(legs) ? undefined : legs; };
  const legs = { local: legsOf('local'), express: legsOf('express') };
  const minutes = { local: legs.local && minutesOf(legs.local), express: legs.express && minutesOf(legs.express) };
  const verdict = known && minutes[pick] && roadVerdict(minutes[pick]);
  const shown = ROAD_SIDES.filter(side => minutes[side]);
  const slow = legs[pick] && slowestSpot(pick, legs[pick]);
  return <section className="dash-panel road-ahead" data-verdict={verdict} aria-labelledby="car-road">
    <h2 id="car-road" className="car-title">{s.title}</h2>
    {shut.local && shut.express ? <p className="road-shut">{s.shut.both}</p> : ROAD_SIDES.map(side => closed[side] && <p key={side} className="road-shut">{(shut[side] ? s.shut : s.lanesShut)[side]}{open && `: ${s.instead[side]}`}</p>)}
    {!known && <p>{s.noClosures}</p>}
    {verdict && <p className="road-verdict" data-verdict={verdict}>{s.verdict[verdict]}</p>}
    <p className="small muted">{s.stretch}</p>
    {!live && <p>{looking ? s.loading : s.failed}</p>}
    {live && <div className="road-sides">{ROAD_SIDES.map(side => <div key={side} data-pick={open && side === pick}>
      <strong>{s.sides[side]}</strong><span>{s.sideNote[side]}</span>
      {minutes[side] ? <><b className="car-min">{minutes[side].now}<small> {c.min}</small></b><span>{c.usually(minutes[side].usual)}</span></> : <b className="car-none">{closed[side] ? c.closed : c.noTime}</b>}
    </div>)}</div>}
    <div className="road-photo">
      <img src={`${import.meta.env.BASE_URL}car/road.jpg`} alt="" width={PHOTO.width} height={PHOTO.height} />
      <svg viewBox={`0 0 ${PHOTO.width} ${PHOTO.height}`} aria-hidden="true">{shown.map(side => {
        const runs = roadRuns(side, legs[side]!);
        return <g key={side}>{runs.map((run, i) => <path key={i} className="road-edge" d={run.d} />)}{runs.map((run, i) => <path key={i} data-step={run.step} d={run.d} />)}</g>;
      })}</svg>
      {NAMES.map(([name, side]) => <span key={name} className="road-name" data-place={name} data-side={side} style={at(ROAD_PLACES[name])}>{s.places[name]}</span>)}
      {pins.map((report, i) => <span key={report.id} className="road-pin" aria-hidden="true" style={at(report.spot!)}>{i + 1}</span>)}
    </div>
    {live && shown.length > 0 && <>
      <div className="road-strip" aria-hidden="true">
        {shown.map(side => { const cells = roadCells(legs[side]!); return <div key={side} className="road-row"><span>{s.sides[side]}</span><div className="road-bar">{cells.map((cell, i) => <i key={i} data-step={cell.step} style={{ flexGrow: cell.share }} />)}</div>
          <span className="road-usual">{s.usualRow}</span><div className="road-bar" data-usual="">{cells.map((cell, i) => <i key={i} data-step={cell.usualStep} style={{ flexGrow: cell.share }} />)}</div></div>; })}
        <div className="road-row"><span /><div className="road-ticks">{(['parkway', 'i95', 'bridge'] as const).map(name => <span key={name} style={{ left: `${placeShare(shown[0]!, ROAD_PLACES[name]) * 100}%` }}>{name === 'bridge' ? s.bridgeShort : s.places[name]}</span>)}</div>
          <span /><div className="road-clock"><span style={{ marginLeft: `${placeShare(shown[0]!, ROAD_PLACES.i95) * 100}%` }}>{s.clock}</span></div></div>
      </div>
      <p className="road-key">{s.steps.map((step, i) => <span key={step} data-step={i}>{step}</span>)}</p>
      {slow && <p className="small">{s.slowest(s.sides[pick], slow.mph, s.near[slow.place])}</p>}
    </>}
    {children}
    {open && <><h3 className="car-title">{s.lanes}</h3>
    <p className="road-first"><span>{s.picks[pick][0]![0]}</span> <strong>{s.picks[pick][0]![1]}</strong></p>
    <ol className="road-lanes" role="list">{(['express', 'express', 'local', 'local'] as const).map((side, i) => <li key={i} data-pick={side === pick}><span aria-hidden="true">↑</span>{s.lane[side]}</li>)}</ol>
    <dl className="road-picks">{s.picks[pick].slice(1).map(([where, lane]) => <div key={where}><dt>{where}</dt><dd>{lane}</dd></div>)}</dl></>}
    <p className="small muted">{live ? s.credit(formatTime12(live.at, 'America/New_York', lang)) : 'Roads © OpenStreetMap · USGS'}</p>
  </section>;
}
