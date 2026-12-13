import { LiveIndicator } from './LiveIndicator';
import { LIVE_MAX_AGE_MS, type LiveBusSnapshot } from '../domain/liveBus';
import { serverClockTime } from '../domain/phoneClock';
import { MyBusFallback } from './MyBusFallback';
import type { Dataset, Departure } from '../domain/types';
import type { Strings, Lang } from './i18n';
import { localYmd, formatTime12 } from '../domain/time';
import type { LiveRequestState } from './useLiveBus';
export function LiveBusStatus({ state, snapshot, dep, now, t, lang, tz, lockStatus, lockVehicleId, lastObservedAt, skippedKnown, hasStopChanges, ds }: { ds?: Dataset; state: LiveRequestState; snapshot?: LiveBusSnapshot; dep: Departure; now: number; t: Strings; lang: Lang; tz: string; lockStatus: string; lockVehicleId?: string; lastObservedAt?: number; skippedKnown?: boolean; hasStopChanges?: boolean }) {
  const l = t.live;
  // Only the locked bus counts: a report from a bus the rider declined must never read as live (lock.ts).
  const newest = snapshot?.observations.filter((o) => o.tripInstanceId === dep.tripInstanceId && (!lockVehicleId || o.vehicleId === lockVehicleId)).sort((a, b) => b.observedAt - a.observedAt)[0];
  const fresh = state === 'available' && newest && now - newest.observedAt <= LIVE_MAX_AGE_MS;
  const shown = lockStatus === 'cancelled' ? 'cancelled' : lockStatus === 'needs_confirmation' ? 'confirmation'
    : state === 'checking' || state === 'ambiguous' || state === 'unreachable' ? state : fresh ? 'available' : 'missing';
  const message = shown === 'unreachable' && lastObservedAt !== undefined
    ? `${l.unreachable} ${l.lastGps(Math.max(0, Math.floor((now - lastObservedAt) / 1000)))}` : l[shown];
  const updateFresh = snapshot?.updates.state === 'ok' && now - snapshot.receivedAt <= LIVE_MAX_AGE_MS;
  const prediction = updateFresh && !['cancelled', 'confirmation', 'ambiguous'].includes(shown) ? snapshot.predictions.find((p) => p.stopIndex === dep.stopIndex && p.kind === 'departure' && p.observedAt <= now && now - p.observedAt <= LIVE_MAX_AGE_MS) : undefined;
  const postedAt = prediction && serverClockTime(prediction.at, prediction.clockOffsetMs);
  const predictionTime = postedAt !== undefined && prediction ? formatTime12(postedAt, tz, lang)
    + (localYmd(postedAt, tz) !== localYmd(serverClockTime(now, prediction.clockOffsetMs), tz)
      ? ' · ' + new Intl.DateTimeFormat(lang, { timeZone: tz, dateStyle: 'medium' }).format(postedAt) : '') : '';
  const skipped = skippedKnown || (updateFresh && snapshot.updatedAt && now - snapshot.updatedAt <= LIVE_MAX_AGE_MS && snapshot.skippedStops.includes(dep.stopIndex));
  const compactPrediction = !snapshot?.cancelledAt && prediction;
  if (shown === 'missing' && !skipped && !hasStopChanges) return <aside className="card live-bus-status warn" data-testid="live-bus-status">
    <span className="sr-only" role="status">{compactPrediction ? l.gpsMissing : l.missing}</span><strong>{compactPrediction ? l.gpsMissing : l.missing}</strong>
    {compactPrediction && <p><strong>{l.prediction(predictionTime)}</strong><br />{l.predictionAge(Math.max(0, Math.floor((now - prediction.observedAt) / 1000)))}</p>}
    <MyBusFallback key="mybus-fallback" ds={ds} dep={dep} lang={lang} />
  </aside>;
  return <aside className={`card live-bus-status ${['missing', 'ambiguous', 'confirmation', 'cancelled', 'unreachable'].includes(shown) ? 'warn' : ''}`} data-testid="live-bus-status">
    <span className="sr-only" role="status">{message}</span>
    <strong className={shown === 'available' ? 'live-glow' : undefined}>{shown !== 'checking' && <LiveIndicator live={shown === 'available'} />}{message}</strong>
    {newest && <p>{l.age(Math.max(0, Math.floor((now - newest.observedAt) / 1000)))}</p>}
    {!fresh && shown !== 'checking' && (shown !== 'unreachable' || lockStatus !== 'tracked') && <p>{l.fallback}</p>}
    {skipped ? <p className="warn" role="alert">{l.skipped}</p> : prediction && !snapshot?.cancelledAt
      ? <p><strong>{l.prediction(predictionTime)}</strong><br />{l.predictionAge(Math.max(0, Math.floor((now - prediction.observedAt) / 1000)))}{prediction.at < now && <><br />{l.predictionPast}</>}</p>
      : <p>{l.predictionMissing}</p>}
    {hasStopChanges && !skipped && <p className="warn">{t.ride.uncertain.service_change}</p>}
    <p className="small">{l.source}</p>
    <MyBusFallback key="mybus-fallback" ds={ds} dep={dep} lang={lang} />
  </aside>;
}
