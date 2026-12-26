import { expect, it } from 'vitest';
import { createRouter } from '../../worker/service';
import { addressKey, tooManyRequests } from '../../worker/read-limit';
import { ownerAuthorization, OWNER_SECRET_MIN } from '../../worker/owner-history';
import { liveDataset as ds } from '../helpers/liveBus';

const ORIGIN = 'https://jwchr.github.io', IP = '203.0.113.7';
/** Counts like Cloudflare's binding: `max` calls per key pass, the rest are refused. */
function limiter(max: number) {
  const calls = new Map<string, number>();
  return { calls, limit: async ({ key }: { key: string }) => {
    const n = (calls.get(key) ?? 0) + 1; calls.set(key, n); return { success: n <= max };
  } };
}
function harness(PUBLIC_READS?: unknown) {
  let forwarded = 0;
  const router = createRouter(ds);
  const env = { PUBLIC_READS, FEED: { idFromName: () => 'corridor', get: () => ({ fetch: async () => { forwarded++; return Response.json({ ok: true }); } }) } };
  const ask = (path: string, ip: string | null = IP, init: RequestInit = {}) => router.fetch(new Request('https://test' + path, {
    ...init, headers: { origin: ORIGIN, ...(ip ? { 'cf-connecting-ip': ip } : {}), ...init.headers },
  }), env as never);
  return { ask, get forwarded() { return forwarded; } };
}

it('stops an address that asks too often before it reaches the shared feed object, and leaves other riders alone', async () => {
  const h = harness(limiter(2));
  expect((await h.ask('/v1/stats')).status).toBe(200);
  expect((await h.ask('/v1/buses')).status).toBe(200);
  const reached = h.forwarded;
  const refused = await h.ask('/v1/stats');
  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe('60');
  // The page must be able to read the answer, and nothing may keep a copy of it.
  expect(refused.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  expect(refused.headers.get('cache-control')).toBe('no-store');
  expect((await h.ask('/v1/ride-alerts', IP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(429);
  expect(h.forwarded).toBe(reached);
  expect((await h.ask('/v1/stats', '198.51.100.4')).status).toBe(200);
});

it('never blocks a rider when the counter is missing, fails, or has no address to count', async () => {
  const broken = { limit: async () => { throw new Error('synthetic counter outage'); } };
  expect((await harness().ask('/v1/stats')).status).toBe(200);
  expect((await harness(broken).ask('/v1/stats')).status).toBe(200);
  expect((await harness(limiter(0)).ask('/v1/stats', null)).status).toBe(200);
  expect(await tooManyRequests(new Request('https://test', { headers: { 'cf-connecting-ip': IP } }), limiter(0))).toBe(true);
});

it('counts one IPv6 home line as one address', () => {
  expect(addressKey(IP)).toBe(IP);
  expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2');
  expect(addressKey('2001:DB8:0001:0002::1')).toBe('2001:db8:1:2');
  expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0');
  expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'));
  expect(addressKey('::1')).toBe('0:0:0:0');
  expect(addressKey('::ffff:192.0.2.1')).not.toBe(addressKey('::ffff:192.0.2.2')); // IPv4 inside IPv6 stays one by one
});

it('keeps the owner door closed when its key is too short to be safe', async () => {
  const ask = (secret: string) => ownerAuthorization(new Request('https://test', { headers: { authorization: `Bearer ${secret}` } }), secret);
  expect((await ask('k'.repeat(OWNER_SECRET_MIN - 1)))?.status).toBe(404);
  expect(await ask('k'.repeat(OWNER_SECRET_MIN))).toBeUndefined();
});
