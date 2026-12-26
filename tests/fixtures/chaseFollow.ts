import { expect, type Page } from '@playwright/test';
import { demoDataset } from '../../src/data/demo';
import { LIVE_SOURCE } from '../../src/domain/liveBus';
import { chasePhone, chaseRoadStops } from './chaseRoads';

const API = 'https://dale-live.test.workers.dev';
const NOW = Date.parse('2026-11-04T07:20:00-05:00');
const TRIP = 'L0-WKDY-420@20261104';
export const roadRequest = /\/data\/roads\.dat\?v=\d+-\d+$/;

export async function follow(page: Page, lang: 'en' | 'es', { accuracy = 12, denied = false, liveStop = () => 0, skipped = () => [], down = () => false, noTimes = () => false, cancelled = () => false, gps = () => undefined }: {
  accuracy?: number; denied?: boolean; liveStop?: () => number; skipped?: () => number[]; down?: () => boolean; noTimes?: () => boolean; cancelled?: () => boolean;
  /** Where the bus's GPS puts it: just short of the live stop with the report, or just past it with no report.
   * Five and five and a half minutes on, since the first position is miles back. */
  gps?: () => 'short' | 'past' | undefined;
} = {}) {
  const dataset = structuredClone(demoDataset);
  dataset.meta = { ...dataset.meta, demo: false, realtime: { provider: 'njt-bus-g2' } };
  dataset.stops = dataset.stops.map(stop => ({ ...stop, ...chaseRoadStops[stop.id as keyof typeof chaseRoadStops] }));
  const cors = { 'access-control-allow-origin': '*' };
  await page.clock.install({ time: NOW });
  await page.addInitScript(({ lang, accuracy, denied, point }) => {
    localStorage.setItem('arriba.settings.v1', JSON.stringify({ lang, skin: 'household', theme: 'light' }));
    localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{
      id: 'synthetic-commute', label: 'Test commute', fromStopId: 'D1', toStopId: 'PABT', routeIds: ['R165'],
    }]));
    const state = { watches: 0, stops: 0, update: undefined as ((lat: number, lon: number, ageMs?: number, accuracyM?: number) => void) | undefined,
      fail: undefined as ((code: number) => void) | undefined, sent: [] as ShareData[], shareError: '' };
    Reflect.set(window, 'chaseTest', state);
    Object.defineProperty(navigator, 'geolocation', { value: {
      watchPosition(success: PositionCallback, error: PositionErrorCallback) {
        state.watches++;
        state.fail = code => error({ code, PERMISSION_DENIED: 1 } as GeolocationPositionError);
        state.update = (latitude, longitude, ageMs = 0, accuracyM = accuracy) => success({
          coords: { latitude, longitude, accuracy: accuracyM }, timestamp: Date.now() - ageMs,
        } as GeolocationPosition);
        queueMicrotask(() => {
          if (denied) error({ code: 1, PERMISSION_DENIED: 1 } as GeolocationPositionError);
          else state.update?.(point.lat, point.lon);
        });
        return state.watches;
      },
      clearWatch() { state.stops++; state.update = undefined; },
    } });
    Object.defineProperty(navigator, 'share', { value: async (payload: ShareData) => {
      if (state.shareError) throw new DOMException('Mocked share error', state.shareError);
      state.sent.push(payload);
    } });
  }, { lang, accuracy, denied, point: chasePhone });
  await page.route(API + '/**', route => route.fulfill({ status: 503, headers: cors }));
  await page.route(API + '/v1/schedule', route => route.fulfill({ json: dataset, headers: cors }));
  await page.route(API + '/v1/live?**', route => {
    if (down()) return route.fulfill({ status: 503, headers: cors });
    const stopIndex = liveStop();
    const stopIds = ['D1', 'D2', 'D3', 'D4', 'PABT'], stopId = stopIds[stopIndex]!;
    const point = dataset.stops.find(stop => stop.id === stopId)!;
    const side = gps(), beside = dataset.stops.find(stop => stop.id === stopIds[stopIndex + (side === 'past' ? 1 : -1)]) ?? point;
    return route.fulfill({ headers: cors, json: {
      v: 1, source: LIVE_SOURCE, feedVersion: dataset.meta.feedVersion, tripInstanceId: TRIP, receivedAt: { short: NOW + 300_000, past: NOW + 330_000, none: NOW }[gps() ?? 'none'],
      vehicles: { state: 'ok' }, updates: { state: 'ok' }, updatedAt: NOW - 10_000,
      observations: [{ tripInstanceId: TRIP, vehicleId: 'synthetic-bus', ...(side ? {
        observedAt: side === 'past' ? NOW + 330_000 : NOW + 300_000,
        lat: point.lat + (beside.lat - point.lat) / 20, lon: point.lon + (beside.lon - point.lon) / 20,
      } : { observedAt: NOW - (stopIndex === 0 ? 5_000 : 1_000),
        lat: stopIndex === 0 ? 40.88 : point.lat, lon: stopIndex === 0 ? -74.045 : point.lon }),
        ...(side !== 'past' && { stopCall: { status: 'stopped_at', stopIndex, stopId } }) }],
      predictions: noTimes() ? [] : [1, 18, 30].map((minutes, i) => ({ stopIndex: i + 1, at: NOW + minutes * 60_000, observedAt: NOW - 10_000, kind: 'departure' })),
      skippedStops: skipped(), ...(cancelled() && { cancelledAt: NOW - 10_000 }),
    } });
  });
  await page.goto('/?live=1');
  await page.locator('.just-left').click();
  await page.getByRole('button', { name: lang === 'es' ? /165 hacia New York.*7:00/ : /165 to New York.*7:00/ }).click();
  const screen = page.locator('.follow-bus');
  await expect(screen.locator('.follow-stop').nth(1)).toContainText(lang === 'es' ? 'Predicción de NJ Transit' : 'NJ Transit prediction');
  return screen;
}
