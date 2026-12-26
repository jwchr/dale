import type { ReactNode } from 'react';
import { liveNow } from '../data/appClock';
import type { LiveTrainTimes } from '../domain/liveTrainTimes';
import { HOBOKEN_CHANGE, PABT_TO_PATH, VIA_HOBOKEN, type PathHome, type PathTiming, type PathToNy } from '../domain/pathTrips';
import type { Lang, Strings } from './i18n';
import { LineName, trainDepartureClock, TrainDepartureNote, trainHomeAt, trainReadingAge } from './TrainsHome';
import { trainsHomeStrings } from './trainsHomeStrings';

type Display = { lang: Lang; now: number; clock: (at: number) => string };
type TripDisplay<T> = Display & { trip: T; times: LiveTrainTimes };

function PathDetails({ summary, path, times, lang, now, children }: {
  summary: string; path: PathTiming; times: LiveTrainTimes; lang: Lang; now: number; children: ReactNode;
}) {
  const s = trainsHomeStrings[lang].path;
  const trainAge = trainReadingAge([{ times }], now, lang);
  return <details className="path-trip">
    <summary>{summary}</summary>
    <div className="small">
      {children}
      {trainAge && <p className="muted">{trainAge}</p>}
      <p className="muted">{path.kind === 'live' ? s.source(Math.max(0, Math.floor((liveNow(now) - path.at) / 60_000))) : s.estimate}</p>
    </div>
  </details>;
}

export function PathHomeLine({ trip, times, lang, now, clock }: TripDisplay<PathHome>) {
  const { path, train, leg } = trip;
  const s = trainsHomeStrings[lang], p = s.path;
  const homeAt = trainHomeAt(times, leg) ?? trip.homeAt;
  const depart = trainDepartureClock(train, times);
  return <PathDetails summary={p.summary(clock(trip.leaveBy), s.home(clock(homeAt)))} path={path} times={times} lang={lang} now={now}>
    <p>{p.walk(PABT_TO_PATH.walk / 60_000, PABT_TO_PATH.miles)}</p>
    <p>{path.kind === 'live' ? p.live(p.hoboken, clock(path.expectedAt), path.ride / 60_000)
      : p.usual(p.hoboken, path.gap / 60_000, VIA_HOBOKEN / 60_000)}</p>
    <p>{p.change(HOBOKEN_CHANGE / 60_000, clock(depart))}{' '}<LineName code={train.legs[0].line} />{' '}
      <TrainDepartureNote train={train} times={times} lang={lang} clock={clock} /></p>
    <p>{s.arrives(clock(times.arrives), train.station.name)}{', '}
      {(leg.onFoot ? s.onFoot : s.drive)(leg.minutes, leg.metres)}{', '}<strong>{s.home(clock(homeAt))}</strong></p>
  </PathDetails>;
}

export function PathToNyLine({ trip, times, lang, now, clock, words, home }: TripDisplay<PathToNy> & {
  words: Strings['nyNow']; home: boolean;
}) {
  const { path, train } = trip, { drive } = train;
  const s = trainsHomeStrings[lang], p = s.path;
  const leave = home ? words.leaveHome : Math.abs(train.leaveBy - now) <= 60_000 ? words.leaveNow : words.leaveHere;
  return <PathDetails summary={p.summary(clock(train.leaveBy), p.streetAt(clock(trip.arrivalAt)))} path={path} times={times} lang={lang} now={now}>
    <p>{leave} <span className="nowrap">{clock(train.leaveBy)}</span>{' · '}
      <span className="nowrap">{words.miles((drive.metres / 1609.344).toFixed(1))}</span>{' · '}
      <span className="nowrap">🚗{words.minutes(Math.ceil(drive.seconds / 60))}</span></p>
    <p>{s.boards(train.station.name)} <span className="nowrap">{clock(trainDepartureClock(train, times))}</span>{' '}
      <LineName code={train.legs[0].line} />{' '}<TrainDepartureNote train={train} times={times} lang={lang} clock={clock} /></p>
    <p>{s.arrives(clock(trip.hobokenAt), p.hoboken)}</p>
    <p>{path.kind === 'live' ? p.live(p.street, clock(path.expectedAt), path.ride / 60_000) : p.usual(p.street, path.gap / 60_000)}
      {', '}<strong>{p.streetAt(clock(trip.arrivalAt))}</strong></p>
  </PathDetails>;
}
