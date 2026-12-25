import { useEffect, useState } from 'react';
import { byId } from '../domain/datasetIndex';
import type { BusSession } from '../domain/busLock';
import type { GateAnswer } from '../domain/gate';
import { gateAlertStep, type GateAlert, type GateWatch, type PostedGate } from '../domain/gateAlert';
import { onlyByCorrection } from '../domain/holidayCorrections';
import type { Dataset, Departure } from '../domain/types';
import { readRidePrefs } from './RideMode';
import { chime } from './stopAlertOutputs';

interface GateBus { dep: Departure; session: BusSession }

export function watchedGateBus(ds: Dataset, api: string | undefined, lock: GateBus | undefined, now: number): GateBus | undefined {
  if (!lock || !api || ds.meta.demo) return undefined;
  const { dep, session } = lock;
  if (!['viewing', 'waiting', 'arrived'].includes(session.phase) ||
    ['cancelled', 'ended'].includes(session.lock.status) ||
    now >= dep.departs + 60 * 60_000) return undefined;
  return byId(ds).stops.get(dep.pattern.stopIds[dep.stopIndex] ?? '')?.terminal === 'PABT' ? lock : undefined;
}

/** NJ Transit is asked about buses leaving within the hour, so a later bus has no gate yet whatever its route's
 * last check said. The five minutes leave time for that first check. */
const GATE_CHECK_LEAD_MS = 55 * 60_000;
/** Whether "no gate" is a real answer for this bus. A failed or old check of its route is not one (CodeRabbit, #557),
 * nor is one for a bus that runs only by a holiday correction: NJ Transit posts its gate under another bus. */
export function followedGateKnown(ds: Dataset, dep: Departure, now: number, snapshot: { known: boolean; answered: readonly string[] }, posted: boolean): boolean {
  return snapshot.known && !onlyByCorrection(ds, dep.tripId, dep.serviceDate) && (posted || dep.departs - now > GATE_CHECK_LEAD_MS || snapshot.answered.includes(dep.route.shortName));
}

interface RetainedWatch { key: string; startedAt: number; watch?: GateWatch; lastAlert?: GateAlert }
// Keep evidence through remounts of the same lock, never a history of previous locks.
const watches = new Map<string, RetainedWatch>();

export function useGateAlert(bus: GateBus | undefined, known: boolean, answer: GateAnswer | undefined) {
  const key = bus && JSON.stringify([bus.session.id, bus.dep.tripInstanceId, bus.dep.stopIndex]);
  const canAlert = bus?.session.phase === 'viewing' || bus?.session.phase === 'waiting';
  const gate = answer?.status === 'posted' ? answer.gate : undefined;
  const door = answer?.status === 'posted' ? answer.door : undefined;
  const [history, setHistory] = useState<RetainedWatch>();
  const [banner, setBanner] = useState<{ key: string; alert: GateAlert }>();
  const [slowKey, setSlowKey] = useState<string>();

  // A door added or dropped for the same gate keeps the banner; another gate, or another known door, ends it.
  const matches = (posted: PostedGate) => posted.gate === gate && (!posted.door || !door || posted.door === door);
  const outdated = !!banner && (banner.key !== key || known && !matches(banner.alert.gate));
  // Unknown (the phone was locked, or a check failed) hides the banner but does not count as the rider's OK.
  // It names only the door posted now (Codex, #557). A door change with no door posted now has nothing to say.
  const doorOnly = banner?.alert.from?.gate === gate && !door;
  const visibleBanner = banner && gate !== undefined && known && !outdated && !doorOnly
    ? { ...banner.alert, gate: { gate, ...(door ? { door } : {}) } } : undefined;

  useEffect(() => {
    if (outdated) setBanner(undefined);
  }, [outdated]);

  useEffect(() => {
    if (!key) { watches.clear(); setHistory(undefined); return; }
    let retained = watches.get(key);
    if (!retained) {
      watches.clear();
      retained = { key, startedAt: performance.now() };
      watches.set(key, retained);
    }
    const posted = gate === undefined ? undefined : { gate, ...(door === undefined ? {} : { door }) };
    const { watch, alert } = gateAlertStep(retained.watch, known && document.visibilityState !== 'hidden', posted);
    const raised = canAlert ? alert : undefined;
    if (watch !== retained.watch) {
      retained = { ...retained, watch, lastAlert: alert ?? retained.lastAlert };
      watches.set(key, retained);
    }
    setHistory(retained);
    if (raised) {
      setBanner({ key, alert: raised });
      try { navigator.vibrate?.([200, 100, 200]); } catch { /* The banner also works without vibration. */ }
      if (readRidePrefs().sound) chime();
    }
  }, [key, known, gate, door, canAlert]);

  useEffect(() => {
    setSlowKey(undefined);
    if (!key) return;
    const startedAt = watches.get(key)?.startedAt ?? performance.now();
    const timeout = setTimeout(() => setSlowKey(key), Math.max(0, 10_000 - (performance.now() - startedAt)));
    return () => clearTimeout(timeout);
  }, [key]);

  const current = history?.key === key ? history : undefined;
  return {
    banner: visibleBanner,
    dismiss: () => setBanner(undefined),
    lastGate: current?.watch?.last,
    changedFrom: current?.lastAlert?.kind === 'changed' ? current.lastAlert.from : undefined,
    slow: !!key && slowKey === key,
  };
}
