import { describe, expect, it } from 'vitest';
import type { LatestResponse } from '../../src/domain/latestReadings';
import { LatestReadings, LATEST_MAX_BYTES, parseLatestReading } from '../../worker/latest-readings';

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
  });

  it('uses the Eastern clock to keep the newest alerts from the same date', () => {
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

  it('reads back a saved copy with each reading\'s own times, and skips what it cannot trust', () => {
    const latest = new LatestReadings();
    latest.accept('crossingTimes', now - 120_000, JSON.stringify([{ routeTravelTime: 12 }]));
    latest.fail('crossingTimes', 'http-error', now - 60_000);
    latest.accept('nws-alerts', now - 30_000, JSON.stringify({ features: [] }));
    const restored = new LatestReadings();
    restored.restore(latest.body(now), now);
    expect(packet(restored)).toEqual(packet(latest));
    expect(restored.unsaved()).toBeUndefined();

    const saved = JSON.parse(latest.body(now)) as LatestResponse;
    const tamper = (change: (source: Record<string, unknown>) => void) => {
      const copy = structuredClone(saved);
      change(copy.sources.find(source => source.name === 'crossingTimes') as unknown as Record<string, unknown>);
      const fresh = new LatestReadings();
      fresh.restore(JSON.stringify(copy), now);
      return packet(fresh).sources.find(source => source.name === 'crossingTimes');
    };
    const blank = { name: 'crossingTimes', group: 'crossings', agency: 'Port Authority', items: [] };
    expect(tamper(source => { source.items = [{ routeTravelTime: { nested: 1 } }]; })).toEqual(blank);
    expect(tamper(source => { source.items = 'not a list'; })).toEqual(blank);
    expect(tamper(source => { delete source.receivedAt; delete source.failedAt; })).toEqual(blank);
    expect(tamper(source => { source.receivedAt = 'yesterday'; delete source.failedAt; })).toEqual(blank);
    expect(tamper(source => { source.name = 'unknownFeed'; })).toEqual(blank);
    expect(tamper(source => { source.omitted = 1.5; })).toEqual(blank);
    expect(tamper(source => { source.lastFailure = 'Bad <b>code</b>'; })).toEqual(blank);
    expect(tamper(source => { source.items = [{ 'bad key': 1 }]; })).toEqual(blank);
    // One bad source leaves the others readable (Codex on #530).
    const copy = structuredClone(saved);
    (copy.sources.find(source => source.name === 'crossingTimes') as unknown as Record<string, unknown>).omitted = 1.5;
    const partial = new LatestReadings();
    partial.restore(JSON.stringify(copy), now);
    expect(packet(partial).sources.find(source => source.name === 'nws-alerts')?.receivedAt).toBe(now - 30_000);
    for (const text of ['{', '[]', JSON.stringify({ v: 2, sources: saved.sources })]) {
      const fresh = new LatestReadings();
      fresh.restore(text, now);
      expect(packet(fresh).sources.every(source => source.receivedAt === undefined && source.items.length === 0)).toBe(true);
    }
  });

  it('keeps a change pending until a saved copy is stored', () => {
    const latest = new LatestReadings();
    expect(latest.unsaved()).toBeUndefined();
    latest.accept('crossingTimes', now, JSON.stringify([{ routeTravelTime: 12 }]));
    const first = latest.unsaved();
    expect(first).toBeDefined();
    // A failed write never calls saved(), so the change stays pending.
    expect(latest.unsaved()).toBe(first);
    latest.saved(first!);
    expect(latest.unsaved()).toBeUndefined();
    latest.accept('crossingTimes', now - 60_000, JSON.stringify([{ routeTravelTime: 9 }]));
    expect(latest.unsaved()).toBeUndefined();
    latest.fail('crossingTimes', 'http-error', now + 1_000);
    const second = latest.unsaved();
    latest.accept('nws-alerts', now + 2_000, JSON.stringify({ features: [] }));
    // A change made while a copy was being written stays pending after that write.
    latest.saved(second!);
    expect(latest.unsaved()).toBeDefined();
  });

  it.each([['a field its parser never shows', { vehicleId: 'synthetic-bus' }], ['a link off the agency sites', { link: 'https://example.invalid/x' }],
    ['a field from another parser', { routeTravelTime: 12 }], ['a mixed-case link field', { Link: 'https://example.invalid/x' }],
    ['an email address in shown text', { title: 'Write to someone@example.invalid' }], ['markup in shown text', { title: '<b>Detour</b>' }],
  ] as const)('skips a saved source with %s (Codex rounds 3 and 4)', (_label, extra) => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, '<rss><channel><item><title>Detour</title><link>https://www.njtransit.com/item</link></item></channel></rss>');
    latest.accept('nws-alerts', now, JSON.stringify({ features: [] }));
    const copy = JSON.parse(latest.body(now));
    const advisories = copy.sources.find((s: { name: string }) => s.name === 'njtBusAdvisories');
    expect(advisories.items).toEqual([{ title: 'Detour', link: 'https://www.njtransit.com/item' }]);
    const clean = new LatestReadings();
    clean.restore(JSON.stringify(copy), now);
    expect(JSON.parse(clean.body(now)).sources.find((s: { name: string }) => s.name === 'njtBusAdvisories').items).toEqual(advisories.items);
    Object.assign(advisories.items[0], extra);
    const restored = new LatestReadings();
    restored.restore(JSON.stringify(copy), now);
    const body = JSON.parse(restored.body(now));
    expect(body.sources.find((s: { name: string }) => s.name === 'njtBusAdvisories').items).toEqual([]);
    const [key, value] = Object.entries(extra)[0]!;
    expect(JSON.stringify(body)).not.toContain(JSON.stringify({ [key]: value }).slice(1, -1));
    expect(body.sources.find((s: { name: string }) => s.name === 'nws-alerts').receivedAt).toBe(now);
  });

  it('skips saved items that have no successful reading time (Codex round 4)', () => {
    const latest = new LatestReadings();
    latest.accept('njtBusAdvisories', now, '<rss><channel><item><title>Detour</title><link>https://www.njtransit.com/item</link></item></channel></rss>');
    const copy = JSON.parse(latest.body(now));
    const advisories = copy.sources.find((s: { name: string }) => s.name === 'njtBusAdvisories');
    delete advisories.receivedAt;
    Object.assign(advisories, { failedAt: now, lastFailure: 'http-error' });
    const restored = new LatestReadings();
    restored.restore(JSON.stringify(copy), now);
    expect(JSON.stringify(JSON.parse(restored.body(now)))).not.toContain('Detour');
  });

  it.each([['a future receivedAt', { receivedAt: now + 61_000 }], ['a future failedAt', { failedAt: now + 61_000, lastFailure: 'http-error' }],
    ['a zero receivedAt', { receivedAt: 0 }]] as const)('skips a saved source with %s (Codex round 2)', (_label, times) => {
    const latest = new LatestReadings();
    latest.accept('crossingTimes', now, JSON.stringify([{ routeTravelTime: 12 }]));
    latest.accept('nws-alerts', now, JSON.stringify({ features: [] }));
    const copy = JSON.parse(latest.body(now));
    const crossing = copy.sources.find((s: { name: string }) => s.name === 'crossingTimes');
    delete crossing.receivedAt;
    Object.assign(crossing, times);
    const restored = new LatestReadings();
    restored.restore(JSON.stringify(copy), now);
    const body = JSON.parse(restored.body(now));
    expect(body.sources.find((s: { name: string }) => s.name === 'crossingTimes').items).toEqual([]);
    expect(body.sources.find((s: { name: string }) => s.name === 'nws-alerts').receivedAt).toBe(now);
    // One minute of clock skew is allowed.
    Object.assign(crossing, { receivedAt: now + 60_000 }); delete crossing.failedAt; delete crossing.lastFailure;
    const skewed = new LatestReadings();
    skewed.restore(JSON.stringify(copy), now);
    expect(JSON.parse(skewed.body(now)).sources.find((s: { name: string }) => s.name === 'crossingTimes').receivedAt).toBe(now + 60_000);
  });

  it('keeps a restored omitted count and still stays under the cap when newer feeds grow', () => {
    const big = (title: string, width: number) => rss(Array.from({ length: 100 }, (_, n) =>
      `<item><title>${title} ${n}</title><description>${'雪'.repeat(width)}</description></item>`).join(''));
    const first = new LatestReadings();
    for (const [i, name] of ['incidents', 'activeIncidents', 'activeCongestion', 'njtBusAdvisories'].entries()) {
      first.accept(name, now - 100_000 + 10_000 * i, big(name, 600));
    }
    const restored = new LatestReadings();
    restored.restore(first.body(now), now);
    const before = packet(restored).sources.find(source => source.name === 'incidents');
    expect(before?.omitted).toBe(100);
    restored.accept('activeConstruction', now, big('activeConstruction', 600));
    const body = restored.body(now);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(LATEST_MAX_BYTES);
    const sources = (JSON.parse(body) as LatestResponse).sources;
    expect(sources.find(source => source.name === 'incidents')?.omitted).toBe(100);
    const congestion = sources.find(source => source.name === 'activeIncidents');
    expect((congestion?.omitted ?? 0) + (congestion?.items.length ?? 0)).toBe(100);
    expect(congestion?.omitted).toBeGreaterThan(0);
  });
});
