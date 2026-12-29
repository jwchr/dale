import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { unpackSchedule } from '../../src/domain/packedSchedule';
import { createRouter } from '../../worker/service';
import { nyDataset, nyTrip } from '../helpers/nyNow';

const origin = 'https://jwchr.github.io';

function setup() {
  const dataset = nyDataset(2, [nyTrip('fixture-trip', [0, 5, 10])]);
  dataset.stops[0]!.name = 'Estación de prueba';
  const router = createRouter(dataset);
  const env = {
    NJT_API_USERNAME: '', NJT_API_PASSWORD: '',
    get FEED(): never { throw new Error('Static schedule routes must not access the transit feed'); },
  };
  const get = (path: string, from = origin, method = 'GET', v = 'v1') => router.fetch(
    new Request(`https://worker.example.test/${v}/${path}`, { method, headers: { origin: from } }), env,
  );
  return { dataset, get };
}

afterEach(() => vi.restoreAllMocks());

it('returns the exact schedule body SHA-256 and hashes it once for concurrent and later checks', async () => {
  const digest = vi.spyOn(crypto.subtle, 'digest');
  const { dataset, get } = setup();
  const schedule = await get('schedule');
  expect(schedule.status).toBe(200);
  const bytes = Buffer.from(await schedule.arrayBuffer());
  expect(bytes.toString('utf8')).toBe(JSON.stringify(dataset));
  // The schedule's ETag is that same hash (worker speed #9), so the first schedule answer hashes once and later checks reuse it.
  expect(schedule.headers.get('etag')).toBe(`"${createHash('sha256').update(bytes).digest('hex')}"`);
  expect(schedule.headers.get('cache-control')).toBe('public, no-cache');
  expect(digest).toHaveBeenCalledTimes(1);

  const checked = await Promise.all([get('schedule-version'), get('schedule-version')]);
  checked.push(await get('schedule-version'));
  for (const response of checked) {
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    for (const header of ['access-control-allow-origin', 'vary']) {
      expect(response.headers.get(header)).toBe(schedule.headers.get(header));
    }
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ v: 1, version: createHash('sha256').update(bytes).digest('hex') });
  }
  expect(digest).toHaveBeenCalledTimes(1);
});

it('returns 403 to a disallowed Origin on both schedule routes', async () => {
  const { get } = setup();
  for (const path of ['schedule', 'schedule-version']) {
    expect((await get(path, 'https://elsewhere.example')).status).toBe(403);
  }
});

it('rejects queries and non-GET requests on the new endpoint', async () => {
  const { get } = setup();
  expect((await get('schedule-version?extra=rescue')).status).toBe(400);
  expect((await get('schedule-version', origin, 'POST')).status).toBe(405);
});

it('retries the hash after a failed one instead of keeping the failure for the life of the isolate', async () => {
  const { dataset, get } = setup();
  vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new Error('digest failed'));
  const failed = await get('schedule-version');
  expect(failed.status).toBe(503);
  expect(failed.headers.get('content-type')).not.toContain('application/json');
  expect(failed.headers.get('access-control-allow-origin')).toBe(origin);
  expect(await failed.text()).toBe('Schedule version unavailable');
  const retried = await get('schedule-version');
  expect(retried.status).toBe(200);
  expect(await retried.json()).toEqual({ v: 1, version: createHash('sha256').update(JSON.stringify(dataset), 'utf8').digest('hex') });
});

it('serves the same schedule small, naming the version the check answers, to Dale only', async () => {
  const { dataset, get } = setup();
  const small = await get('schedule', origin, 'GET', 'v2');
  expect([small.status, small.headers.get('content-type'), small.headers.get('cache-control')]).toEqual([200, 'application/json', 'public, no-cache']);
  const { version } = await (await get('schedule-version')).json() as { version: string };
  expect(unpackSchedule(await small.json())).toEqual({ raw: JSON.parse(JSON.stringify(dataset)), version });
  expect((await get('schedule', 'https://elsewhere.example', 'GET', 'v2')).status).toBe(403);
  expect((await get('schedule?extra=rescue', origin, 'GET', 'v2')).status).toBe(400);
  expect((await get('schedule', origin, 'POST', 'v2')).status).toBe(405);
});
