import type { Charger, ChargerQuery } from '../../src/domain/chargers';

/** Made-up stations: no real company, address or price. */
export const charger = (n: number, patch: Partial<Charger> = {}): Charger => ({
  id: `made-up-${n}`, company: 'Example Charge', street: `${n} Example Street`, city: 'Sampleton', lat: 40.8 + n / 1000, lon: -74.1,
  stalls: 4, kw: 150, nacs: false, nyc: false, price: 0.4, low: null, perMin: null, times: [], top: false, extras: [], tags: [], seen: '2026-12-20T12:00:00Z', closed: false, ...patch,
});
export const LIST_AT = Date.UTC(2026, 11, 28, 6);
export const question: ChargerQuery = { lat: 40.9, lon: -74.1, miles: 10, leaveOutNyc: true, order: 'cheapest' };
