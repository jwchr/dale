import { useId, useState } from 'react';
import { FlapText } from './FlapText';
import { sampleRailTimetable } from '../data/railSample';
import { railExamples, type RailDay, type RailDirection, type RailStation } from '../domain/railTimetable';
import type { StationChoice } from '../domain/journeyGuide';
import { formatTime12 } from '../domain/time';
import type { Strings } from './i18n';
import { LiveRailBoard } from './LiveRailBoard';
import type { LiveRailBoard as Board } from '../domain/railLive';

export function RailPreview({ station, direction, t, live, liveEnabled = false, lang, now = Date.now() }: {
  station: StationChoice; direction: RailDirection; t: Strings;
  /** Live boards from the Worker; undefined while checking or when live trains are off. */
  live?: Board[]; liveEnabled?: boolean; lang: 'en' | 'es'; now?: number;
}) {
  const [day, setDay] = useState<RailDay>('weekday');
  const id = useId();
  const r = t.rail;
  const journeys = railExamples(sampleRailTimetable, station, direction, day);
  const name = (s: RailStation) => s === 'secaucus' ? 'Secaucus Junction' : s === 'penn' ? 'New York Penn' : t.journey.stations[s];
  // These clocks intentionally have no connection to today's date or the live bus clock.
  const time = (minute: number) => formatTime12(Date.UTC(2000, 0, 1, 0, minute), 'UTC', lang);
  const l = r.live, ok = live?.filter((b): b is Board & { state: 'ok' } => b.state === 'ok') ?? [];
  const missing = live?.filter((b) => b.state !== 'ok') ?? [];
  const sample = <>
    <label htmlFor={`${id}-day`}>{r.day}</label><select id={`${id}-day`} value={day} onChange={e => setDay(e.target.value as RailDay)}>
      <option value="weekday">{r.weekday}</option><option value="weekend">{r.weekend}</option>
    </select>
    <div className="rail-board-title">{r.departures}</div>
    <ul className="rail-options" role="list">
      {journeys.map(journey => {
        const [first, second] = journey.legs;
        const pvlLeg = first.line === 'pascack-valley' ? first : second;
        const train = pvlLeg.train;
        return <li key={journey.id}>
          <details className="rail-option">
            <summary>
              <span className="rail-run"><span className="rail-number"><FlapText text={r.trainFrom(train!, name(pvlLeg.from.station))} /></span><span>{r.via}</span></span>
              <span className="rail-clocks"><span><small>{r.departure} · {name(first.from.station)}</small><strong><FlapText text={time(first.from.minute)} /></strong></span><span><small>{second.to.event === 'call' ? r.stationTime : r.arrival} · {name(second.to.station)}</small><strong><FlapText text={time(second.to.minute)} /></strong></span></span>
              <span className="rail-row-foot"><span>{r.duration(journey.durationMin)}</span><span>{r.steps} <span aria-hidden="true">⌄</span></span></span>
            </summary>
            <ol className="rail-steps">
              <li><strong>{r.board(name(first.from.station), time(first.from.minute))}</strong><p>{direction === 'outbound' ? r.outBoard(train!) : r.returnBoard}</p></li>
              <li><strong>{r.transfer}</strong><p>{r.connection(time(first.to.minute), time(second.from.minute), journey.transferGapMin)}</p><p>{direction === 'outbound' ? r.outTransfer : r.returnTransfer(train!, name(second.to.station))}</p>{first.to.mayLeaveEarly && <p className="small">{r.early}</p>}</li>
              <li><strong>{r.finish(name(second.to.station), time(second.to.minute))}</strong><p>{second.to.event === 'call' ? r.callTime : r.arrivalTime}</p></li>
            </ol>
          </details>
        </li>;
      })}
    </ul>
    <p className="rail-info-strip">{r.transfer}</p>
  </>;
  return <section className="card rail-preview" aria-labelledby={`${id}-title`}>
    <div className="rail-heading"><h2 id={`${id}-title`}>{r.title}</h2><span className={ok.length ? 'badge-live' : 'badge-sched'}>{ok.length ? l.badge : r.sample}</span></div>
    {ok.length ? <>
      {ok.map((board) => <LiveRailBoard key={board.station} board={board} t={t} lang={lang} now={now} />)}
      {missing.map((board) => <p key={board.station} className="small rail-notice">{l.unavailableOne(l.stations[board.station])}</p>)}
      <details className="rail-sample"><summary>{l.sample}</summary>{sample}</details>
    </> : <>
      <p className="small rail-notice">{r.notice}</p>
      {live && <p className="small rail-notice rail-live-off">{l.unavailable}</p>}
      {sample}
    </>}
    <details className="small rail-source"><summary>{r.source}</summary>{ok.length > 0 ? <p>{l.source}</p> : !liveEnabled && <p>{r.availability}</p>}<p>{r.sourceText}</p><p>{r.transferNote}</p></details>
  </section>;
}
