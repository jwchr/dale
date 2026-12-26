import type { ReactNode } from 'react';
import { chaseFixProblem, type CarDrivesState } from '../data/carDrives';
import { catchStops, PARK_AND_WALK_MS } from '../domain/catchStop';
import { missedStop, recommendedStops, type ChaseRow } from '../domain/chaseStops';
import type { Fix } from '../domain/tripProgress';
import type { Strings } from './i18n';
import type { GpsState } from './usePhoneFix';

type Text = Strings['earlierBuses'];

/** Why the phone gives no location at all, or nothing while it still may. */
export const chaseGpsProblem = (s: Text, gps: GpsState) => gps === 'denied' ? `${s.meDenied} ${s.carTurnOn}`
  : gps === 'unsupported' || gps === 'failed' ? s.meFailed : undefined;

function chaseLocationNote(s: Text, phone: Fix | undefined, gps: GpsState, now: number, age: (at: number) => string) {
  const off = chaseGpsProblem(s, gps);
  if (off) return off;
  const problem = phone ? chaseFixProblem(phone, now) : 'invalid';
  if (problem === 'stale') return s.carOld;
  if (problem === 'inaccurate') return s.carInaccurate;
  return problem || !phone ? s.carWaiting
    : s.carLocation(age(phone.at), Math.ceil(phone.accuracyM / 0.3048));
}

export function ChaseCarCard({ s, id, now, phone, gps, drives, result, reporting, retry, retryLocation, age, stopName, hasStops, busDrive, renderStop, renderMissed }: {
  s: Text; id: string; now: number; phone?: Fix; gps: GpsState; drives: CarDrivesState;
  result?: ReturnType<typeof catchStops>; reporting: boolean; hasStops: boolean; retry: () => void; retryLocation: () => void;
  age: (at: number) => string; busDrive?: string; renderMissed: (row: ChaseRow) => ReactNode;
  stopName: (id: string) => string; renderStop: (row: ChaseRow, best: boolean, last: boolean) => ReactNode;
}) {
  const ready = result?.state === 'ready' ? result : undefined;
  const best = ready?.best;
  const missed = ready && missedStop(ready);
  const verdict = best?.verdict === 'catch' ? s.reachable : best?.verdict === 'tight' ? s.tight : s.timetableOnly;
  const fixProblem = phone ? chaseFixProblem(phone, now) : 'invalid';
  const driveFixProblem = drives && drives !== 'failed' && chaseFixProblem(drives.fix, now);
  const mapDate = drives && drives !== 'failed' && drives.result.state === 'ready' ? drives.result.mapDate : undefined;
  // Times on screen belong to the location they were worked out from, not to a newer one still being routed.
  const shown = ready && !fixProblem && drives && drives !== 'failed' ? drives.fix : phone;
  const location = driveFixProblem === 'stale' && !fixProblem ? s.carOld : chaseLocationNote(s, shown, gps, now, age);
  return <section id={id} className="card chase-card" aria-labelledby={`${id}-heading`}>
    <h2 id={`${id}-heading`}>{s.catchTitle}</h2>
    <div className="sr-only" role="status">{best ? `${stopName(best.stopId)} · ${verdict}` : ''}</div>
    {!reporting ? <p>{s.notReporting}</p>
      : !hasStops ? <p>{s.noCatch}</p>
      : drives === 'failed' ? <><p>{s.roadsFailed}</p><button type="button" onClick={retry}>{s.retryRoads}</button></>
      : fixProblem || driveFixProblem === 'stale' || gps !== 'on' ? null
      : ready ? best ? <ol className="earlier-list chase-list">
        {missed && renderMissed(missed)}
        {recommendedStops(ready).map(row => renderStop(row, row === best, row === ready.last))}
      </ol> : <p>{ready.rows.some(row => row.verdict === 'unknown') ? s.unknownCatch : s.noCatch}</p>
      : drives?.result.state === 'outside' && !driveFixProblem ? <p>{s.outsideRoads}</p>
      : <p>{s.workingDrive}</p>}
    <p className={gps === 'on' || gps === 'asking' ? 'small muted' : 'small warn'}>{location}</p>
    {(gps === 'denied' || gps === 'failed') && <button type="button" onClick={retryLocation}>{s.retryRoads}</button>}
    {ready && busDrive && <p className="small muted">{busDrive}</p>}
    {ready && mapDate && <p className="small muted">{s.trafficNote(PARK_AND_WALK_MS / 60_000, mapDate)}</p>}
  </section>;
}
