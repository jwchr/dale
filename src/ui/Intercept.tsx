import { useId, useState, type ReactNode } from 'react';
import { stopDirections, type ChaseRow } from '../domain/chaseStops';
import type { RoadPoint } from '../domain/roads';
import { ButtonLabel } from './BilingualButtons';
import type { Strings } from './i18n';

type Text = Strings['earlierBuses'];

export function interceptTimes(s: Text, clock: (at: number) => string, busAt: number | undefined, car?: ChaseRow) {
  const bus = s.busTime(busAt === undefined ? s.unknown : clock(busAt));
  // A time never splits across lines.
  const line = car?.readyAt === undefined ? bus : `${bus} · ${s.youTime(clock(readyMinute(car.readyAt, busAt) * 60_000))}`;
  return line.replace(/(\d) ([ap])/gi, '$1\u00a0$2').replace(/([ap]\.) (m\.)/gi, '$1\u00a0$2');
}

/** Rounded up, but never past the bus's own minute when the rider is there first, so the times and the minutes to spare agree. */
function readyMinute(at: number, busAt?: number) {
  const up = Math.ceil(at / 60_000);
  return busAt !== undefined && at <= busAt ? Math.min(up, Math.floor(busAt / 60_000)) : up;
}

export function interceptMargin(s: Text, car: ChaseRow) {
  if (car.bus?.source === 'schedule') return s.timetableOnly;
  if (!car.bus || car.readyAt === undefined) return undefined;
  const minutes = Math.floor(car.bus.at / 60_000) - readyMinute(car.readyAt, car.bus.at);
  if (car.verdict === 'late') return s.lateBy(-minutes);
  const spare = s.spare(minutes);
  return car.verdict === 'tight' ? `${spare} · ${s.tight}` : spare;
}

export function Intercept({ s, name, point, times, onWait, open, toggle, children }: {
  s: Text; name: string; point?: RoadPoint; times?: string; onWait: () => void;
  open: boolean; toggle: () => void; children?: ReactNode;
}) {
  const panelId = useId();
  return <>
    <button type="button" className={children ? 'chase-stop-toggle' : 'intercept-toggle'} aria-expanded={open} aria-controls={panelId} onClick={toggle}>
      {children ?? <><ButtonLabel translate={other => other.earlierBuses.intercept}>{s.intercept}</ButtonLabel>
        <span className="sr-only"> · {name}</span></>}
    </button>
    <div id={panelId} className="intercept-panel" hidden={!open}>
      {open && <InterceptPanel {...{ s, name, point, times, onWait }} />}
    </div>
  </>;
}

function InterceptPanel({ s, name, point, times, onWait }: {
  s: Text; name: string; point?: RoadPoint; times?: string; onWait: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const links = point && stopDirections(point, name);
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  async function share() {
    if (!links) return;
    setFailed(false);
    try { await navigator.share(links.share); } catch (error) {
      if ((error as { name?: string } | undefined)?.name !== 'AbortError') setFailed(true);
    }
  }
  return <>
    {times && <p>{times}</p>}
    <div className="lock-actions">
      {links && <a className="primary intercept-maps" href={links.maps} target="_blank" rel="noopener noreferrer">{s.googleMaps}</a>}
      {links && canShare && <button type="button" onClick={() => void share()}>{s.sendToCar}</button>}
      <button type="button" onClick={onWait}>
        <ButtonLabel translate={other => other.earlierBuses.waitHere}>{s.waitHere}</ButtonLabel>
        <span className="sr-only"> · {name}</span>
      </button>
    </div>
    <p className="small warn intercept-feedback" role="status">{failed ? s.shareStopFailed : ''}</p>
    <p className="small muted">{links ? s.stopPrivacy : s.stopWithoutPoint}</p>
  </>;
}
