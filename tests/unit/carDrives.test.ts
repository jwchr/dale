import { expect, it, vi } from 'vitest';
import { driveTargetsKey, roadFileUrl, startCarDrives } from '../../src/data/carDrives';
import type { RoadAnswer, RoadRequest } from '../../src/data/roadRouting';
import { chasePhone } from '../fixtures/chaseRoads';

const now = 10_000_000;
const targets = { key: 'trip:1', points: [{ lat: 40.9, lon: -74.01 }] };
const fix = { ...chasePhone, at: now, accuracyM: 10 };
const later = (ms: number, north = 0) => ({ ...fix, at: now + ms, lat: fix.lat + north });

function setup() {
  const publish = vi.fn();
  const sent: RoadRequest[] = [];
  const worker = {
    onmessage: null as Worker['onmessage'], onerror: null as Worker['onerror'], onmessageerror: null as Worker['onmessageerror'],
    terminate: vi.fn(), postMessage: (message: RoadRequest) => { sent.push(message); },
  };
  const url = roadFileUrl('/dale/', 'https://example.test/dale/');
  const controller = startCarDrives(url, publish, () => worker);
  const reply = (id: number) => worker.onmessage?.call(worker as unknown as Worker, { data: {
    type: 'drive', id, result: { state: 'ready', mapDate: '2026-12-26T06:41:58Z', drives: [{ seconds: 60, metres: 400 }] },
  } satisfies RoadAnswer } as MessageEvent);
  const sendFix = (phone = fix, clock = now, stops = targets) => controller.update({ fix: phone, now: clock, targets: stops });
  return { sent, publish, worker, controller, reply, sendFix };
}

it('loads only a versioned public asset with the Vite base, then sends the fix only to the worker', () => {
  const { sent, sendFix } = setup();
  expect(sent).toEqual([{ type: 'load', url: 'https://example.test/dale/data/roads.dat?v=1-1' }]);
  sendFix();
  expect(sent[1]).toEqual({ type: 'drive', id: 1, from: chasePhone, stops: targets.points });
  expect(roadFileUrl('./', 'https://example.test/dale/index.html')).toBe('https://example.test/dale/data/roads.dat?v=1-1');
});

it('lets the newest waiting fix win and keeps at most one drive in flight', () => {
  const { sent, sendFix, reply, publish } = setup();
  sendFix();
  sendFix(later(1_000, .001), now + 1_000);
  const newest = later(2_000, .002);
  sendFix(newest, now + 2_000);
  expect(sent).toHaveLength(2);
  reply(1);
  expect(publish.mock.lastCall?.[0].fix).toEqual(fix);
  expect(sent).toHaveLength(3);
  expect(sent[2]).toMatchObject({ type: 'drive', id: 2, from: { lat: newest.lat, lon: newest.lon } });
  reply(2);
  expect(publish.mock.lastCall?.[0].fix).toEqual(newest);
});

it('refreshes on movement, every ten seconds and on a stop list change', () => {
  const { sent, reply, sendFix } = setup();
  sendFix();
  reply(1);
  sendFix(later(9_999, .0001), now + 9_999);
  expect(sent).toHaveLength(2);
  sendFix(later(10_000, .0001), now + 10_000);
  expect(sent).toHaveLength(3);
  reply(2);
  sendFix(later(10_001, .001), now + 10_001);
  expect(sent).toHaveLength(4);
  reply(3);
  sendFix(later(10_002, .001), now + 10_002, { ...targets, key: 'trip:2' });
  expect(sent).toHaveLength(5);
});

it('drops answers more than 30 seconds old or for a superseded list', () => {
  const { sent, sendFix, reply, publish } = setup();
  sendFix();
  sendFix(later(30_001), now + 30_001);
  reply(1);
  expect(publish).not.toHaveBeenCalled();
  expect(sent[2]).toMatchObject({ id: 2 });
  sendFix(later(30_002), now + 30_002, { ...targets, key: 'trip:3' });
  reply(2);
  expect(publish.mock.calls).toEqual([[undefined]]);
  expect(sent[3]).toMatchObject({ id: 3 });
  reply(3);
  expect(publish.mock.lastCall?.[0].key).toBe('trip:3');
});

it('blocks poor fixes, drops the result when the watch loses its fix, and ends the worker on close', () => {
  const { sendFix, reply, publish, controller, worker, sent } = setup();
  sendFix({ ...fix, accuracyM: 101 });
  expect(sent).toHaveLength(1);
  sendFix();
  controller.update({ now, targets });
  reply(1);
  expect(publish.mock.calls).toEqual([[undefined]]);
  sendFix();
  controller.stop();
  expect(worker.terminate).toHaveBeenCalledOnce();
  reply(2);
  expect(publish.mock.calls).toEqual([[undefined]]);
});

it('reports an unavailable Worker as a recoverable load failure', () => {
  const publish = vi.fn();
  startCarDrives('https://example.test/data/roads.dat?v=1-1', publish, () => { throw new Error('No Worker'); });
  expect(publish).toHaveBeenCalledExactlyOnceWith('failed');
});

it('follows the bus without starting over, and dates each drive by the bus position it used', () => {
  const { sent, reply, sendFix, publish } = setup();
  const at = (lat: number, busAt: number) => ({ ...targets, points: [...targets.points, { lat, lon: -74 }], busAt });
  sendFix(fix, now, at(40.8, now - 5_000));
  sendFix(fix, now + 1_000, at(40.81, now));
  expect(publish).not.toHaveBeenCalledWith(undefined);
  reply(1);
  expect(publish.mock.lastCall?.[0].busAt).toBe(now - 5_000);
  sendFix(fix, now + 10_000, at(40.81, now));
  expect(sent[2]).toMatchObject({ stops: [targets.points[0], { lat: 40.81, lon: -74 }] });
  reply(2);
  expect(publish.mock.lastCall?.[0].busAt).toBe(now);
});

it('starts over when the rider accepts another bus on the same trip with the same stops', () => {
  const { sent, reply, sendFix, publish } = setup();
  const rows = [{ index: 1, stopId: 'D2', point: targets.points[0] }];
  const bus = (vehicleId?: string) => ({ ...targets, key: driveTargetsKey('trip', vehicleId, rows) });
  sendFix(fix, now, bus('one'));
  reply(1);
  sendFix(later(3_000), now + 3_000, bus('one'));
  expect(sent).toHaveLength(2);
  sendFix(later(3_000), now + 3_000, bus('two'));
  expect(publish.mock.lastCall?.[0]).toBeUndefined();
  expect(sent).toHaveLength(3);
});
