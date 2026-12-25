import { describe, expect, it } from 'vitest';
import { createBusSession, type BusSession } from '../../src/domain/busLock';
import { gateAlertStep } from '../../src/domain/gateAlert';
import { nextDepartures } from '../../src/domain/schedule';
import { followedGateKnown, watchedGateBus } from '../../src/ui/useGateAlert';
import { dataset, NOW } from '../helpers/gates';

const gate212 = { gate: '212' };
const door1 = { ...gate212, door: '1' };
const door2 = { ...gate212, door: '2' };
const gate214 = { gate: '214' };

describe('followed-bus gate alerts', () => {
  it('ignores an unknown answer, even when it contains a posting', () => {
    const before = { last: door1 };
    expect(gateAlertStep(undefined, false, door1)).toEqual({ watch: undefined });
    const next = gateAlertStep(before, false, gate214);
    expect(next.watch).toBe(before);
    expect(next.alert).toBeUndefined();
  });

  it('uses the first known answer only as a baseline, with or without a posting', () => {
    expect(gateAlertStep(undefined, true, undefined)).toEqual({ watch: {} });
    expect(gateAlertStep(undefined, true, door1)).toEqual({ watch: { last: door1 } });
  });

  it('reports the first posting after a known empty answer', () => {
    expect(gateAlertStep({}, true, door1)).toEqual({
      watch: { last: door1 }, alert: { kind: 'posted', gate: door1 },
    });
  });

  it('reports changes of gate or known door and includes the previous posting', () => {
    for (const gate of [gate214, door2]) {
      expect(gateAlertStep({ last: door1 }, true, gate)).toEqual({
        watch: { last: gate }, alert: { kind: 'changed', gate, from: door1 },
      });
    }
  });

  it('quietly learns an added door and remembers it when the door disappears', () => {
    const learned = gateAlertStep({ last: gate212 }, true, door1);
    expect(learned).toEqual({ watch: { last: door1 } });
    expect(gateAlertStep(learned.watch, true, gate212)).toEqual(learned);
    expect(gateAlertStep(learned.watch, true, door1)).toEqual(learned);
  });

  it('keeps the previous posting through missing answers and only alerts if it changes', () => {
    const before = { last: door1 };
    const missing = gateAlertStep(before, true, undefined);
    expect(missing).toEqual({ watch: before });
    expect(gateAlertStep(missing.watch, true, door1)).toEqual({ watch: before });
    expect(gateAlertStep(missing.watch, true, gate214)).toEqual({
      watch: { last: gate214 }, alert: { kind: 'changed', gate: gate214, from: door1 },
    });
  });
});

describe('which followed bus is watched for a gate', () => {
  const dep = nextDepartures(dataset, { stopId: 'p', toStopId: 'd' }, NOW, 1)[0]!;
  const session = createBusSession(dep, NOW);
  const bus = (patch: Partial<BusSession> = {}, status: BusSession['lock']['status'] = 'tracked') =>
    ({ dep, session: { ...session, ...patch, lock: { ...session.lock, status } } });

  it('watches a bus from the Port Authority until an hour after its time', () => {
    const lock = bus();
    expect(watchedGateBus(dataset, 'api', lock, NOW)).toBe(lock);
    expect(watchedGateBus(dataset, 'api', lock, dep.departs + 60 * 60_000 - 1)).toBe(lock);
    expect(watchedGateBus(dataset, 'api', lock, dep.departs + 60 * 60_000)).toBeUndefined();
  });

  it('keeps watching while the exact bus needs confirming or stopped reporting', () => {
    for (const status of ['scheduled_only', 'needs_confirmation', 'stale', 'vanished'] as const) {
      const lock = bus({}, status);
      expect(watchedGateBus(dataset, 'api', lock, NOW)).toBe(lock);
    }
  });

  it('stops for a cancelled or ended bus and once the rider is on board', () => {
    expect(watchedGateBus(dataset, 'api', bus({}, 'cancelled'), NOW)).toBeUndefined();
    expect(watchedGateBus(dataset, 'api', bus({}, 'ended'), NOW)).toBeUndefined();
    expect(watchedGateBus(dataset, 'api', bus({ phase: 'onboard' }), NOW)).toBeUndefined();
  });

  it('never watches demo data, a missing server or another terminal', () => {
    expect(watchedGateBus({ ...dataset, meta: { ...dataset.meta, demo: true } }, 'api', bus(), NOW)).toBeUndefined();
    expect(watchedGateBus(dataset, undefined, bus(), NOW)).toBeUndefined();
    const elsewhere = { ...dataset, stops: dataset.stops.map(({ terminal: _terminal, ...stop }) => stop) };
    expect(watchedGateBus(elsewhere, 'api', bus(), NOW)).toBeUndefined();
  });
});

describe('whether "no gate" is a real answer for the followed bus', () => {
  const dep = nextDepartures(dataset, { stopId: 'p', toStopId: 'd' }, NOW, 1)[0]!;
  const ready = { known: true, answered: ['165'] }, failed = { known: true, answered: ['166'] };

  it('needs a fresh answer for its own route once it leaves within the hour', () => {
    expect(followedGateKnown(dataset, dep, NOW, ready, false)).toBe(true);
    expect(followedGateKnown(dataset, dep, NOW, failed, false)).toBe(false);
    expect(followedGateKnown(dataset, dep, NOW, { known: false, answered: ['165'] }, true)).toBe(false);
  });
  it('keeps a gate that is still posted, and a bus too far off to be checked has none yet', () => {
    expect(followedGateKnown(dataset, dep, NOW, failed, true)).toBe(true);
    expect(followedGateKnown(dataset, dep, dep.departs - 55 * 60_000, failed, false)).toBe(false);
    expect(followedGateKnown(dataset, dep, dep.departs - 55 * 60_000 - 1, failed, false)).toBe(true);
  });
  it('never says "no gate yet" for a bus that runs only by a holiday correction', () => {
    const corrected = (date: string) => ({ ...dataset, calendars: { daily: { ...dataset.calendars.daily!, corrected: [date] } } });
    expect(followedGateKnown(corrected('20261126'), dep, NOW, ready, false)).toBe(false);
    expect(followedGateKnown(corrected('20261127'), dep, NOW, ready, false)).toBe(true);
  });
});
