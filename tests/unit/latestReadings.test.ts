import { describe, expect, it } from 'vitest';
import type { LatestResponse } from '../../src/domain/latestReadings';
import { LatestReadings, LATEST_MAX_BYTES, MAX_TOTAL_SAVED_TEXT, parseLatestReading, savedKeys } from '../../worker/latest-readings';

const now = Date.UTC(2026, 11, 18, 17);
const parse = (name: string, data: unknown) => parseLatestReading(name, JSON.stringify(data));
const rss = (items: string) => '<?xml version="1.0"?><rss xmlns:dc="urn:dc"><channel>' + items + '</channel></rss>';
const packet = (latest: LatestReadings) => JSON.parse(latest.body(now)) as LatestResponse;

describe('Saved data parser', () => {
  it('keeps only crossing fields, and strips markup and addresses from free text', () => {
    const result = parse('crossingTimes', [{
      crossingDisplayName: 'Sample Tunnel', facilityModifier: 'Upper level', travelDirection: 'To NY',
      cardinalDirection: 'Eastbound', isCrossingClosed: false, routeTravelTime: 12,
      routeTravelTimeHist: '9', routeSpeed: 20, routeSpeedHist: 30, infomationalText: '<b>Delays</b> contact&#64;example.invalid',
      timeStamp: '12:01 PM', isDataAvailable: true, author: 'Synthetic Staff', extra: 'private',
    }]);
    expect(result).toEqual([{
      crossingDisplayName: 'Sample Tunnel', facilityModifier: 'Upper level', travelDirection: 'To NY',
      cardinalDirection: 'Eastbound', isCrossingClosed: false, routeTravelTime: 12,
      routeTravelTimeHist: '9', routeSpeed: 20, routeSpeedHist: 30, infomationalText: 'Delays',
      timeStamp: '12:01 PM', isDataAvailable: true,
    }]);
  });

  it.each(['crossingAlerts', 'pathAlerts'])('drops staff names from %s display records', name => {
    const result = parse(name, [{
      Subject: 'Lane closure', SentMessage: '<p>Use the left lane.</p>', SentDate: '12/18/2026', SentTime: '12:00 PM',
      state: 'Active', SentBy: 'Private Staff Name', author: 'Private Author', 'dc:creator': 'Private Creator',
      webMaster: 'Private Webmaster', managingEditor: 'Private Editor',
    }]);
    expect(JSON.stringify(result)).not.toContain('Private Staff Name');
    expect(result).toEqual([{ Subject: 'Lane closure', SentMessage: 'Use the left lane.', SentDate: '12/18/2026', SentTime: '12:00 PM', state: 'Active' }]);
  });

  it.each(['crossingIncidents', 'terminalIncidents'])('projects case-insensitive incident fields in %s', name => {
    expect(parse(name, { data: [] })).toEqual([]);
    expect(parse(name, { data: [{
      TITLE: 'Road blocked', LastUpdated: 123, subject: { private: 'nested' }, facility: 'Sample Bridge',
      Location: 'Test Avenue', status: false, CreatedBy: 'Synthetic Staff', SentBy: 'Synthetic Staff',
    }] })).toEqual([{ TITLE: 'Road blocked', LastUpdated: 123, facility: 'Sample Bridge', Location: 'Test Avenue' }]);
  });

  it('reads Port Authority incident text from incidentMessage, keeping the allowlist (CodeRabbit, #482)', () => {
    expect(parse('crossingIncidents', { status: 'Success', data: [{
      incidentMessage: { subject: 'Bridge & Tunnel Alert', preMessage: 'The Sample Crossing has the right lane closed.',
        formVariableItems: [{ variableName: 'Base Message', val: ['x'] }], CreatedBy: 'Synthetic Staff', 'Updated-By': 'Synthetic Staff',
        sysVarTodayDateFormat: 'mm-dd-yyyy' },
      CreatedDate: '1797655535250', ModifiedDate: '1797655535250',
    }] })).toEqual([{ subject: 'Bridge & Tunnel Alert', message: 'The Sample Crossing has the right lane closed.', updateddate: 1797655535250 }]);
  });

  it('keeps an incident whose row has a key named like an Object built-in (Neon, #482 delta 1)', () => {
    expect(parse('crossingIncidents', { data: [{ constructor: 'x', toString: 'y', incidentMessage: { subject: 'Sample Alert' } }] }))
      .toEqual([{ subject: 'Sample Alert' }]);
  });

  it('flattens PATH trains from destinations without identifiers or extra feed fields', () => {
    expect(parse('pathArrivals', { results: [{ consideredStation: 'SAMPLE', destinations: [{
      label: 'ToNY', messages: [{
        headSign: 'Sample Station', arrivalTimeMessage: '3 min', lastUpdated: '2026-12-18T12:00:00-05:00',
        vehicleId: 'synthetic-vehicle', SentBy: 'Synthetic Staff',
      }],
    }] }] })).toEqual([{
      consideredStation: 'SAMPLE', label: 'ToNY', headSign: 'Sample Station', arrivalTimeMessage: '3 min',
      lastUpdated: '2026-12-18T12:00:00-05:00',
    }]);
  });

  it('keeps the place of a report, only when it reads as one', () => {
    const item = (point: string) => `<item><title>I-80 : Crash</title><georss:point>${point}</georss:point></item>`;
    const xml = rss(['40.8512345 -73.9512345', '40.85', 'somewhere', '40.8,-73.9'].map(item).join('')).replace('<rss ', '<rss xmlns:georss="urn:geo" ');
    expect(parseLatestReading('incidents', xml)!.map(({ point }) => point)).toEqual(['40.85123 -73.95123', undefined, undefined, undefined]);
  });
  it.each(['incidents', 'njtBusAdvisories'])('keeps only RSS item text and approved HTTPS links in %s', name => {
    const xml = rss('<webMaster>Private Webmaster</webMaster><managingEditor>Private Editor</managingEditor>'
      + '<item><title>Road &amp; rail</title><description><![CDATA[<b>Delay</b> westbound staff@example.invalid]]></description>'
      + '<pubDate>Fri, 18 Dec 2026 17:00:00 GMT</pubDate><link>https://www.njtransit.com/item?a=1&amp;b=2</link>'
      + '<author>Private Author</author><dc:creator>Private Creator</dc:creator><guid>Private ID</guid></item>'
      + '<item><title>Second</title><link>https://511nj.org/event/1</link></item>'
      + ['http://511nj.org/event', 'https://511nj.org.example.invalid/', 'https://user@511nj.org/',
        'https://511nj.org/event?contact=staff%40example.invalid'].map((link, n) => `<item><title>Other ${n}</title><link>${link}</link></item>`).join(''));
    expect(parseLatestReading(name, xml)).toEqual([
      { title: 'Road & rail', description: 'Delay westbound', pubDate: 'Fri, 18 Dec 2026 17:00:00 GMT', link: 'https://www.njtransit.com/item?a=1&b=2' },
      { title: 'Second', link: 'https://511nj.org/event/1' },
      ...Array.from({ length: 4 }, (_, n) => ({ title: 'Other ' + n })),
    ]);
    expect(parseLatestReading(name, rss(''))).toEqual([]);
  });

  it('projects NWS alerts without geometry, contacts or full messages', () => {
    expect(parse('nws-alerts', { features: [{
      geometry: { coordinates: [1, 2] }, properties: {
        event: 'Sample Flood Watch', headline: 'Flooding possible', areaDesc: 'Sample County', severity: 'Minor',
        effective: '2026-12-18T17:00:00Z', expires: '2026-12-19T02:00:00Z', sender: 'staff@example.invalid', description: 'Not allowed',
      },
    }] })).toEqual([{
      event: 'Sample Flood Watch', headline: 'Flooding possible', areaDesc: 'Sample County', severity: 'Minor',
      effective: '2026-12-18T17:00:00Z', expires: '2026-12-19T02:00:00Z',
    }]);
  });

  it('keeps weather observations in Celsius, km/h and metres, including zero values', () => {
    const measurement = (value: number | null, unitCode: string) => ({ value, unitCode: 'wmoUnit:' + unitCode });
    const properties = {
      station: 'https://invalid.example/unneeded', timestamp: '2026-12-18T17:00:00Z', textDescription: '<b>Rain</b>',
      temperature: measurement(0, 'degC'), windSpeed: measurement(12, 'km_h-1'), visibility: measurement(600, 'm'),
      dewpoint: measurement(20, 'degC'),
    };
    expect(parse('nws-observation/KEWR', { properties })).toEqual([{
      station: 'KEWR', timestamp: properties.timestamp, textDescription: 'Rain', temperature: 0, windSpeed: 12, visibility: 600,
    }]);
    expect(parse('nws-observation/KEWR', { properties: { ...properties, temperature: measurement(null, 'degC'), visibility: measurement(2, 'km') } }))
      .toEqual([{ station: 'KEWR', timestamp: properties.timestamp, textDescription: 'Rain', windSpeed: 12 }]);
  });

  it('keeps the next 12 hourly periods and skips grid data', () => {
    const periods = Array.from({ length: 14 }, (_, n) => ({
      startTime: new Date(now + 3_600_000 * n).toISOString(), temperature: 30 + n, temperatureUnit: 'F',
      shortForecast: 'Clear', detailedForecast: 'Unneeded', probabilityOfPrecipitation: { value: n, unitCode: 'wmoUnit:percent' },
    }));
    expect(parse('nws-forecast/midtown', { properties: { periods } })).toEqual(periods.slice(0, 12).map((period, n) => ({
      startTime: period.startTime, temperature: period.temperature, temperatureUnit: 'F', shortForecast: 'Clear', probabilityOfPrecipitation: n,
    })));
    expect(parse('nws-grid/midtown', { properties: { periods } })).toBeUndefined();
  });

  it.each([
    ['crossingTimes', '[{"routeTravelTime":'],
    ['crossingAlerts', '["broken"]'],
    ['crossingIncidents', '{"data":true}'],
    ['pathArrivals', '{"results":[{"consideredStation":"SAMPLE","destinations":[null]}]}'],
    ['incidents', '<rss><channel><item><title>Cut off</item></channel></rss>'],
    ['incidents', '<rss><channel><item><title>Unescaped & outside CDATA</title></item></channel></rss>'],
    ['incidents', '<!DOCTYPE rss><rss><channel></channel></rss>'],
    ['njtBusAdvisories', '<rss></rss>'],
    ['nws-alerts', '{"features":[{}]}'],
    ['nws-forecast/midtown', '{"properties":{}}'],
  ])('ignores malformed %s without throwing', (name, text) => {
    expect(parseLatestReading(name, text)).toBeUndefined();
  });

  it('caps text at 600 characters and keeps the newest 100 items by date', () => {
    const items = Array.from({ length: 105 }, (_, i) => (
      `<item><title>${'x'.repeat(700)}</title><pubDate>${new Date(now + i * 60_000).toUTCString()}</pubDate></item>`
    ));
    const parsed = parseLatestReading('incidents', rss(items.join('')))!;
    expect(parsed).toHaveLength(100);
    expect(parsed[0]).toEqual({ title: 'x'.repeat(600), pubDate: new Date(now + 104 * 60_000).toUTCString() });
    expect(parsed[99]?.pubDate).toBe(new Date(now + 5 * 60_000).toUTCString());
    const latest = new LatestReadings();
    latest.accept('incidents', now, rss(items.join('')));
    expect(JSON.parse(latest.body(now))).toMatchObject({ omitted: 5 });
    latest.accept('incidents', now + 1000, rss(items.slice(0, 100).join('')));
    expect(JSON.parse(latest.body(now + 1000))).not.toHaveProperty('omitted');
  });

  it('uses the alert clock to keep the newest alerts from the same date', () => {
    const alerts = Array.from({ length: 105 }, (_, n) => ({
      Subject: `Notice ${n}`, SentDate: '12/18/2026', SentTime: `${9 + Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')} AM`,
    }));
    const parsed = parse('crossingAlerts', alerts)!;
    expect(parsed).toHaveLength(100);
    expect(parsed[0]?.Subject).toBe('Notice 104');
    expect(parsed[99]?.Subject).toBe('Notice 5');
  });
});

describe('Newest readings in memory', () => {
  it('keeps a last good reading through a failed fetch and malformed answer until a new success', () => {
    const latest = new LatestReadings();
    const find = () => packet(latest).sources.find(source => source.name === 'crossingTimes');
    latest.accept('crossingTimes', now - 120_000, JSON.stringify([{ routeTravelTime: 12 }]));
    latest.fail('crossingTimes', 'http-error', now - 60_000);
    latest.accept('crossingTimes', now - 10_000, '{');
    expect(find()).toEqual({
      name: 'crossingTimes', group: 'crossings', agency: 'Port Authority',
      receivedAt: now - 120_000, failedAt: now - 10_000, lastFailure: 'unreadable', items: [{ routeTravelTime: 12 }],
    });
    latest.accept('crossingTimes', now, JSON.stringify([{ routeTravelTime: 9 }]));
    expect(find()).toEqual({
      name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', receivedAt: now, items: [{ routeTravelTime: 9 }],
    });
  });

  it('keeps the last good items when a nonempty answer has nothing to show, but a real empty answer clears them (CodeRabbit, #482)', () => {
    const latest = new LatestReadings();
    const items = () => packet(latest).sources.find(source => source.name === 'crossingTimes')?.items;
    latest.accept('crossingTimes', now - 120_000, JSON.stringify([{ routeTravelTime: 12 }]));
    latest.accept('crossingTimes', now - 60_000, JSON.stringify([{ error: 'maintenance' }]));
    expect(items()).toEqual([{ routeTravelTime: 12 }]);
    // The old items stay, marked as a failed last try (Greptile, #482).
    const failed = packet(latest).sources.find(source => source.name === 'crossingTimes');
    expect(failed).toMatchObject({ receivedAt: now - 120_000, failedAt: now - 60_000, lastFailure: 'unreadable' });
    latest.accept('crossingTimes', now, JSON.stringify([]));
    expect(items()).toEqual([]);
  });

  it('caps the serialized response by UTF-8 bytes, drops old items first and keeps every source', () => {
    const latest = new LatestReadings();
    const initialSources = packet(latest).sources.map(source => source.name);
    const bigReading = (title: string) => rss(Array.from({ length: 100 }, (_, n) =>
      `<item><title>${title} ${n}</title><description>${'雪'.repeat(600)}</description></item>`).join(''));
    for (const [i, name] of ['incidents', 'activeIncidents', 'activeCongestion', 'njtBusAdvisories'].entries()) {
      latest.accept(name, now - 100_000 + 10_000 * i, bigReading(name));
    }
    const body = latest.body(now);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(LATEST_MAX_BYTES);
    const sources = (JSON.parse(body) as LatestResponse).sources;
    expect(sources.map(source => source.name)).toEqual(initialSources);
    expect(sources.find(source => source.name === 'incidents')?.items).toEqual([]);
    // The page says items were left out instead of showing a quiet feed (Greptile, #482).
    expect(sources.find(source => source.name === 'incidents')?.omitted).toBe(100);
    expect(sources.find(source => source.name === 'njtBusAdvisories')?.omitted).toBeUndefined();
    expect(sources.find(source => source.name === 'njtBusAdvisories')?.items).toHaveLength(100);
    expect(sources.find(source => source.name === 'activeIncidents')?.items[0]?.title).toBe('activeIncidents 0');
    expect(Buffer.byteLength(body)).toBeGreaterThan(LATEST_MAX_BYTES - 2_000);
  });

  it('reads the Port Authority alert clock as UTC when it drops the oldest items', () => {
    const latest = new LatestReadings(), big = '雪'.repeat(600);
    // Stamped 14:00 UTC (9 AM Eastern), before every report below. Read as Eastern it would look five hours newer.
    latest.accept('crossingAlerts', now, JSON.stringify([{ Subject: 'Old notice', SentDate: '12/18/2026', SentTime: '14:00:00' }]));
    for (const name of ['incidents', 'activeIncidents', 'activeCongestion', 'njtBusAdvisories']) {
      latest.accept(name, now, rss(Array.from({ length: 100 }, (_, n) =>
        `<item><title>${name} ${n}</title><description>${big}</description><pubDate>${new Date(now - 3600_000).toUTCString()}</pubDate></item>`).join('')));
    }
    const sources = (JSON.parse(latest.body(now)) as LatestResponse).sources;
    expect(sources.find(source => source.name === 'crossingAlerts')).toMatchObject({ items: [], omitted: 1 });
  });

  it.each([['99/99/2026', '99:99:99'], ['02/31/2027', '15:47:58'], ['12/18/2026', '25:00:00'], ['12/18/2026', '13:00 PM']])(
    'never keeps an alert with an impossible stamp (%s %s) as the newest', (SentDate, SentTime) => {
      const alerts = Array.from({ length: 101 }, (_, n) => ({ Subject: `Notice ${n}`, SentDate: '12/17/2026', SentTime: '10:00:00' }));
      const latest = new LatestReadings();
      latest.accept('crossingAlerts', now, JSON.stringify([{ Subject: 'Garbled', SentDate, SentTime }, ...alerts]));
      const items = (JSON.parse(latest.body(now)) as LatestResponse).sources.find(source => source.name === 'crossingAlerts')!.items;
      expect(items).toHaveLength(100);
      expect(JSON.stringify(items)).not.toContain('Garbled');
    });

  it('counts the omitted field against the cap when the answer is just over it', () => {
    // Small old items drop first; the newest feed's filler moves the full size one byte at a time.
    const build = (filler: number) => {
      const latest = new LatestReadings();
      latest.accept('incidents', now - 100_000, rss(Array.from({ length: 100 }, (_, n) => `<item><title>a${n}</title></item>`).join('')));
      for (const [i, name] of ['activeIncidents', 'activeCongestion'].entries()) {
        latest.accept(name, now - 90_000 + 10_000 * i, rss(Array.from({ length: 100 }, (_, n) =>
          `<item><title>${name} ${n}</title><description>${'雪'.repeat(600)}</description></item>`).join('')));
      }
      latest.accept('njtBusAdvisories', now - 10_000, rss(Array.from({ length: 100 }, (_, n) => {
        const extra = Math.floor(filler / 100) + (n < filler % 100 ? 1 : 0);
        return `<item><title>advisory ${n}</title><description>${'雪'.repeat(450)}${'x'.repeat(1 + extra)}</description></item>`;
      }).join('')));
      return latest.body(now);
    };
    const base = build(0);
    expect(base).not.toContain('"omitted"');
    for (let over = 1; over <= 30; over++) {
      const body = build(LATEST_MAX_BYTES - Buffer.byteLength(base) + over);
      expect(body).toContain('"omitted"');
      expect(Buffer.byteLength(body), `${over} bytes over`).toBeLessThanOrEqual(LATEST_MAX_BYTES);
    }
  });

  const saveAll = (latest: LatestReadings, store = new Map<string, unknown>()) => {
    const unsaved = latest.unsaved();
    if (unsaved) { for (const [key, value] of Object.entries(unsaved.entries)) store.set(key, structuredClone(value)); latest.stored(unsaved.version, unsaved.entries); }
    return store;
  };
  const advisory = rss('<item><title>Detour</title><link>https://www.njtransit.com/item</link></item>');

  it('rebuilds the same page after a restart, each reading with its own times', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now - 120_000, advisory);
    latest.fail('nws-alerts', 'http-error', now - 60_000);
    latest.accept('crossingTimes', now - 90_000, JSON.stringify([{ crossingDisplayName: 'Sample Tunnel', routeTravelTime: 12 }]));
    latest.fail('crossingTimes', 'timeout', now - 30_000);
    const restored = new LatestReadings();
    restored.restore(saveAll(latest), now);
    expect(packet(restored)).toEqual(packet(latest));
    expect(packet(restored).sources.find(s => s.name === 'njtBusAdvisories')).toMatchObject({ receivedAt: now - 120_000, items: [{ title: 'Detour' }] });
    expect(restored.unsaved()).toBeUndefined();
  });

  it('skips a saved time ahead of the clock, so it never blocks a newer answer or looks too fresh (Codex on #530)', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now + 45_000, advisory);
    latest.fail('nws-alerts', 'http-error', now + 45_000);
    const restored = new LatestReadings();
    restored.restore(saveAll(latest), now);
    expect(packet(restored).sources.find(s => s.name === 'njtBusAdvisories')).toEqual(packet(new LatestReadings()).sources.find(s => s.name === 'njtBusAdvisories'));
    expect(packet(restored).sources.find(s => s.name === 'nws-alerts')?.failedAt).toBeUndefined();
    restored.accept('njtBusAdvisories', now + 1_000, rss('<item><title>Newer</title></item>'));
    expect(packet(restored).sources.find(s => s.name === 'njtBusAdvisories')).toMatchObject({ receivedAt: now + 1_000, items: [{ title: 'Newer' }] });
  });

  it('restores only what the live parser shows from the saved raw answer', () => {
    const raw = JSON.stringify([{ crossingDisplayName: 'Sample Tunnel', infomationalText: '<b>Delays</b> contact&#64;example.invalid',
      author: 'Synthetic Staff', vehicleId: 'synthetic-bus' }]);
    const restored = new LatestReadings();
    restored.restore(new Map([['latest-raw:crossingTimes', { receivedAt: now - 1_000, text: raw }]]), now);
    const shown = packet(restored).sources.find(s => s.name === 'crossingTimes')!;
    expect(shown.items).toEqual(parseLatestReading('crossingTimes', raw));
    expect(JSON.stringify(shown)).not.toMatch(/Synthetic Staff|synthetic-bus|example\.invalid|<b>/);
  });

  it.each([['an unknown feed', 'latest-raw:noSuchFeed', { receivedAt: now, text: advisory }],
    ['another key', 'state-v1', { receivedAt: now, text: advisory }],
    ['a future receivedAt', 'latest-raw:njtBusAdvisories', { receivedAt: now + 61_000, text: advisory }],
    ['a zero receivedAt', 'latest-raw:njtBusAdvisories', { receivedAt: 0, text: advisory }],
    ['a text that is not a string', 'latest-raw:njtBusAdvisories', { receivedAt: now, text: 12 }],
    ['a bad failure code', 'latest-raw:njtBusAdvisories', { failedAt: now, lastFailure: 'Bad Code' }],
    ['a value that is not an object', 'latest-raw:njtBusAdvisories', 'text'],
  ] as const)('skips a saved answer with %s and keeps the others', (_label, key, value) => {
    const restored = new LatestReadings();
    restored.restore(new Map<string, unknown>([[key, value], ['latest-raw:nws-alerts', { receivedAt: now - 5_000, text: JSON.stringify({ features: [] }) }]]), now);
    const body = packet(restored);
    expect(body.sources.find(s => s.name === 'njtBusAdvisories')).toEqual(expect.objectContaining({ items: [] }));
    expect(body.sources.find(s => s.name === 'njtBusAdvisories')).not.toHaveProperty('receivedAt');
    expect(body.sources.find(s => s.name === 'njtBusAdvisories')).not.toHaveProperty('failedAt');
    expect(body.sources.find(s => s.name === 'nws-alerts')?.receivedAt).toBe(now - 5_000);
  });

  it('saves a feed when its answer or failure changes, or every 10 minutes for the same answer', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, advisory);
    const first = latest.unsaved()!;
    expect(Object.keys(first.entries)).toEqual(['latest-raw:njtBusAdvisories']);
    // A change after the copy was taken stays pending when that copy is stored.
    latest.accept('njtBusAdvisories', now + 30_000, rss('<item><title>New detour</title></item>'));
    latest.stored(first.version, first.entries);
    expect(latest.unsaved()?.entries['latest-raw:njtBusAdvisories']?.text).toContain('New detour');
    saveAll(latest);
    expect(latest.unsaved()).toBeUndefined();
    latest.accept('njtBusAdvisories', now + 60_000, rss('<item><title>New detour</title></item>'));
    expect(latest.unsaved()).toBeUndefined();
    latest.accept('njtBusAdvisories', now + 30_000 + 10 * 60_000, rss('<item><title>New detour</title></item>'));
    expect(latest.unsaved()?.entries['latest-raw:njtBusAdvisories']?.receivedAt).toBe(now + 30_000 + 10 * 60_000);
    saveAll(latest);
    latest.fail('njtBusAdvisories', 'timeout', now + 11 * 60_000);
    expect(latest.unsaved()?.entries['latest-raw:njtBusAdvisories']).toMatchObject({ failedAt: now + 11 * 60_000, lastFailure: 'timeout' });
  });

  it('saves a recovered answer that came back while the failure was still being written (Neon on #530)', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, advisory);
    saveAll(latest);
    latest.fail('njtBusAdvisories', 'timeout', now + 60_000);
    const failing = latest.unsaved()!;
    // The same answer as the stored one returns before the failure's write finishes.
    latest.accept('njtBusAdvisories', now + 120_000, advisory);
    latest.stored(failing.version, failing.entries);
    const entry = latest.unsaved()?.entries['latest-raw:njtBusAdvisories'];
    expect(entry).toMatchObject({ receivedAt: now + 120_000 });
    expect(entry).not.toHaveProperty('lastFailure');
  });

  it('does not save a very large answer, so storage limits are never reached', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, rss('<item><title>Detour</title><description>' + 'x'.repeat(1_600_000) + '</description></item>'));
    const entry = latest.unsaved()?.entries['latest-raw:njtBusAdvisories'];
    expect(entry).toEqual({ receivedAt: now });
    expect(packet(latest).sources.find(s => s.name === 'njtBusAdvisories')?.items[0]?.title).toBe('Detour');
  });

  it('keeps all saved answers together under the memory total, and frees room when an answer shrinks (Codex on #530)', () => {
    const latest = new LatestReadings();
    const big = (title: string) => rss(`<item><title>${title}</title><description>${'x'.repeat(700_000)}</description></item>`);
    const names = savedKeys().map(key => key.slice('latest-raw:'.length)).filter(name => parseLatestReading(name, advisory)?.length);
    const count = Math.ceil(MAX_TOTAL_SAVED_TEXT / 700_000) + 1, used = names.slice(0, count);
    expect(used).toHaveLength(count);
    used.forEach((name, index) => latest.accept(name, now, big('Feed ' + index)));
    const entries = latest.unsaved()!.entries;
    const saved = Object.values(entries).reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0);
    expect(saved).toBeLessThanOrEqual(MAX_TOTAL_SAVED_TEXT);
    const last = used.at(-1)!;
    expect(entries['latest-raw:' + last]).toEqual({ receivedAt: now });
    expect(packet(latest).sources.find(s => s.name === last)?.items[0]?.title).toBe('Feed ' + (count - 1));
    latest.accept(used[0]!, now + 1_000, advisory);
    latest.accept(last, now + 2_000, big('Again'));
    expect(latest.unsaved()!.entries['latest-raw:' + last]?.text).toContain('Again');
  });

  it('counts the saved-answer limit in characters, so a non-Latin-1 answer stays under 2 MB (CodeRabbit on #530)', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, rss(`<item><title>Snow</title><description>${'\u96ea'.repeat(760_000)}</description></item>`));
    expect(latest.unsaved()?.entries['latest-raw:njtBusAdvisories']).toEqual({ receivedAt: now });
    latest.accept('njtBusAdvisories', now + 1_000, rss(`<item><title>Snow</title><description>${'\u96ea'.repeat(700_000)}</description></item>`));
    const text = latest.unsaved()?.entries['latest-raw:njtBusAdvisories']?.text;
    expect(text).toBeDefined();
    expect(text!.length * 2).toBeLessThanOrEqual(1_500_000);
  });
});
