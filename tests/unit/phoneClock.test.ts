import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseLiveSnapshot, LIVE_SOURCE } from '../../src/domain/liveBus';
import { phoneClockOffset, shiftLiveTimes } from '../../src/domain/phoneClock';
import { formatTime12 } from '../../src/domain/time';
import { DepartureTimes } from '../../src/ui/DepartureTimes';
import { strings } from '../../src/ui/i18n';
import { liveDataset, NOW } from '../helpers/liveBus';

const receipt = {
  v: 1, source: LIVE_SOURCE, feedVersion: liveDataset.meta.feedVersion, tripInstanceId: 'T1@20261104',
  receivedAt: NOW, vehicles: { state: 'ok', timestamp: NOW - 20_000 }, updates: { state: 'ok', timestamp: NOW - 20_000 },
  observations: [{ tripInstanceId: 'T1@20261104', vehicleId: 'test-bus', lat: 40, lon: -74, observedAt: NOW - 20_000 }],
  predictions: [{ stopIndex: 1, kind: 'departure', at: NOW + 60_000, observedAt: NOW - 20_000 }],
  skippedStops: [],
};

it.each([-10_000, 0, 10_000])('keeps JSON byte-identical at a %i ms difference', difference => {
  const json = JSON.stringify(receipt);
  expect(phoneClockOffset(NOW, NOW + difference)).toBe(0);
  for (const kind of ['bus', 'departures', 'rail'] as const) {
    expect(shiftLiveTimes(receipt, kind, NOW + difference, String(NOW))).toBe(receipt);
    expect(JSON.stringify(shiftLiveTimes(receipt, kind, NOW + difference, String(NOW)))).toBe(json);
  }
});

it('shifts only live timestamps and keeps the original object intact', () => {
  const offset = -300_000;
  const schedule = { at: NOW, departs: NOW + 90_000, serviceDate: '20261104' };
  const packet = { ...receipt, updatedAt: NOW - 20_000, cancelledAt: NOW - 20_000, schedule,
    observations: [{ ...receipt.observations[0], sourceAt: NOW - 15_000 }] };
  const corrected = shiftLiveTimes(packet, 'bus', NOW + offset, String(NOW));
  expect(corrected).toMatchObject({
    receivedAt: NOW + offset, updatedAt: NOW + offset - 20_000, cancelledAt: NOW + offset - 20_000, schedule,
    observations: [{ observedAt: NOW + offset - 20_000, sourceAt: NOW + offset - 15_000 }],
    predictions: [{ observedAt: NOW + offset - 20_000, at: NOW + offset + 60_000 }],
    vehicles: { timestamp: NOW + offset - 20_000 }, updates: { timestamp: NOW + offset - 20_000 },
  });
  expect(packet.receivedAt).toBe(NOW);
  expect(packet.vehicles.timestamp).toBe(NOW - 20_000);
});

it('still rejects invalid and future bus timestamps after clock conversion', () => {
  const phoneNow = NOW - 300_000;
  const read = (packet: unknown) => parseLiveSnapshot(
    shiftLiveTimes(packet, 'bus', phoneNow, String(NOW)), liveDataset, 'T1', '20261104', phoneNow,
  );
  expect(read(receipt).receivedAt).toBe(phoneNow);
  for (const patch of [
    { receivedAt: NOW + 35_000 },
    { receivedAt: 'today' },
    { vehicles: { state: 'ok', timestamp: NOW + 1 } },
    { observations: [{ ...receipt.observations[0], observedAt: NOW + 1 }] },
    { predictions: [{ ...receipt.predictions[0], observedAt: NOW + 1 }] },
    { updatedAt: NOW + 1 },
    { cancelledAt: NOW + 1 },
  ]) expect(() => read({ ...receipt, ...patch })).toThrow('Invalid live bus response');
});

it.each(['en', 'es'] as const)('keeps the published prediction time and on-time badge in %s', lang => {
  const offset = 180_000;
  const phoneNow = NOW + offset;
  const prediction = parseLiveSnapshot(shiftLiveTimes(receipt, 'bus', phoneNow, String(NOW)), liveDataset, 'T1', '20261104', phoneNow).predictions[0]!;
  const time = (at: number) => formatTime12(at, liveDataset.meta.timezone, lang);
  const html = renderToStaticMarkup(createElement(DepartureTimes, {
    evidence: { kind: 'live', boarding: prediction }, boarding: NOW + 60_000, boardingEstimated: false,
    destination: 'Destination', t: strings[lang], time,
  }));
  expect(html).toContain(`class="dep-time">${time(NOW + 60_000)}</span>`);
  expect(html).toContain('ontime-on-time');
});

it.each([null, '', 'soon'])('changes nothing without a valid Worker answer time (%s), so an older answer keeps its age', header => {
  const phoneNow = NOW + 60_000; // phone clock is right; the answer is a minute old
  for (const kind of ['bus', 'departures', 'rail'] as const) expect(shiftLiveTimes(receipt, kind, phoneNow, header)).toBe(receipt);
  expect(shiftLiveTimes(receipt, 'bus', phoneNow)).toBe(receipt);
});
