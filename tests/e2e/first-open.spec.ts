import { expect, test } from '@playwright/test';
import { liveDataset, NOW } from '../helpers/liveBus';
import { packSchedule } from '../../src/domain/packedSchedule';

const API = 'https://dale-live.test.workers.dev';
test.use({ serviceWorkers: 'block' });

test('a first opening asks for the small timetable only, and Dale\'s photo waits until it is in', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', request => asked.push(new URL(request.url()).pathname));
  const photo = () => asked.some(path => path.startsWith('/backgrounds/'));
  await page.addInitScript(() => localStorage.setItem('arriba.favorites.v1.g2', JSON.stringify([{ id: 'a', label: 'Trip', fromStopId: '2', toStopId: '3', routeIds: ['10'] }])));
  await page.clock.install({ time: NOW });
  let send!: () => void;
  const sent = new Promise<void>(resolve => { send = resolve; });
  await page.route(API + '/**', route => route.abort('failed'));
  await page.route(API + '/v2/schedule', async route => { await sent; await route.fulfill({ json: packSchedule(liveDataset, 'a'.repeat(64)), headers: { 'access-control-allow-origin': '*' } }); });
  await page.goto('/?live=1');
  await expect.poll(() => asked).toContain('/v2/schedule');
  await page.waitForTimeout(700);
  expect(photo(), 'the photo waits').toBe(false);
  send();
  await expect(page.locator('.deps li').first()).toBeVisible();
  await expect.poll(photo).toBe(true);
  expect(asked).not.toContain('/v1/schedule');
});
