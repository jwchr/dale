import { agencyRssLink, type LatestGroup, type LatestItem, type LatestResponse, type LatestSource } from '../src/domain/latestReadings';
import { zonedWallTime } from '../src/domain/time';
import { rssItems } from './latest-rss';
import { TRAFFIC_SOURCES, withoutBom } from './traffic-archive';
import { ALERTS, ROTATION, weatherSourceName } from './weather-archive';

export const LATEST_MAX_BYTES = 512 * 1024;
const MAX_ITEMS = 100, MAX_TEXT = 600;
const agencies = {
  port: 'Port Authority', roads: '511NJ', transit: 'NJ Transit', weather: 'National Weather Service',
};
const CROSSING_FIELDS = ['crossingDisplayName', 'facilityModifier', 'travelDirection', 'cardinalDirection', 'isCrossingClosed',
  'routeTravelTime', 'routeTravelTimeHist', 'routeSpeed', 'routeSpeedHist', 'infomationalText', 'timeStamp', 'isDataAvailable'];
const ALERT_FIELDS = ['Subject', 'SentMessage', 'SentDate', 'SentTime', 'state'];
const INCIDENT_FIELDS = ['title', 'subject', 'description', 'message', 'status', 'facility', 'location', 'startdate', 'updateddate', 'lastupdated'];
const WEATHER_ALERT_FIELDS = ['event', 'headline', 'areaDesc', 'effective', 'expires', 'severity'];
const FORECAST_FIELDS = ['startTime', 'temperature', 'temperatureUnit', 'shortForecast'];
const RSS_FIELDS = ['title', 'description', 'pubDate'];

type Parser = 'rss' | 'crossingTimes' | 'alerts' | 'incidents' | 'pathArrivals' | 'nwsAlerts' | 'observation' | 'forecastHourly';
interface SourceDefinition { name: string; group: LatestGroup; agency: string; parser: Parser; station?: string }
function trafficSource(name: keyof typeof TRAFFIC_SOURCES): SourceDefinition {
  const { feed, shape } = TRAFFIC_SOURCES[name];
  if (feed === 'njt-rss') return { name, group: 'transit-notices', agency: agencies.transit, parser: 'rss' };
  if (feed === '511nj-events') return { name, group: 'incidents', agency: agencies.roads, parser: 'rss' };
  const group = feed === 'panynj-path' ? 'path' : feed === 'panynj-incidents' ? 'incidents' : 'crossings';
  const parser = name === 'crossingTimes' || name === 'pathArrivals' ? name : shape.kind === 'object' ? 'incidents' : 'alerts';
  return { name, group, agency: agencies.port, parser };
}
const definitions: SourceDefinition[] = [
  ...(Object.keys(TRAFFIC_SOURCES) as (keyof typeof TRAFFIC_SOURCES)[]).map(trafficSource),
  ...[ALERTS, ...ROTATION].flatMap(({ kind, id }): SourceDefinition[] => kind === 'gridData' ? [] : [{
    name: weatherSourceName(kind, id), group: 'weather', agency: agencies.weather,
    parser: kind === 'alerts' ? 'nwsAlerts' : kind, ...(kind === 'observation' && { station: id }),
  }]),
];
const sourcesByName = new Map(definitions.map(source => [source.name, source]));
type Row = Record<string, unknown>;
const object = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
function rows(value: unknown): Row[] | undefined {
  if (Array.isArray(value) && value.every(row => object(row))) return value as Row[];
}

const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', commat: '@', period: '.',
};
function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/gi, (entity, name: string) => {
    if (name[0] !== '#') return Object.hasOwn(entities, name) ? entities[name]! : entity;
    const hex = name[1]?.toLowerCase() === 'x';
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
  });
}
// Match addresses in allowed free text as well as dropping contact fields.
const email = /(?<![\p{L}\p{N}.!#$%&'*+/=?^_`{|}~"-])[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~"-]+@[\p{L}\p{N}.-]+/gu;
function cleanText(value: string): string {
  const text = decodeEntities(decodeEntities(value))
    .replace(/<!--[\s\S]*?-->|<\/?[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi, '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(email, '')
    .trim();
  return text.slice(0, MAX_TEXT).replace(/[\ud800-\udbff]$/, '');
}

function select(row: Row, fields: readonly string[], allowBoolean = false): LatestItem {
  const result: LatestItem = {};
  for (const key of fields) {
    const value = row[key];
    if (typeof value === 'string') {
      const text = cleanText(value);
      if (text) result[key] = text;
    } else if ((typeof value === 'number' && Number.isFinite(value)) || (allowBoolean && typeof value === 'boolean')) {
      result[key] = value;
    }
  }
  return result;
}
/** Port Authority's Everbridge names for the shown fields: its text and time (checked on a live answer, Dec 19, 2026). */
const INCIDENT_ALIASES: Readonly<Record<string, string>> = { premessage: 'message', modifieddate: 'updateddate' };
function incidents(row: Row): LatestItem {
  const result: LatestItem = {};
  // Everbridge rows keep their text inside incidentMessage; the same allowlist applies there (CodeRabbit, #482).
  for (const [key, value] of [...Object.entries(row), ...Object.entries(object(row.incidentMessage) ?? {})]) {
    // Own keys only: a row key like "constructor" must not pick up Object's prototype (Neon, #482 delta 1).
    const lower = key.toLowerCase(), alias = Object.hasOwn(INCIDENT_ALIASES, lower) ? INCIDENT_ALIASES[lower] : undefined, field = alias ?? key;
    if (!INCIDENT_FIELDS.includes(field.toLowerCase())) continue;
    // Its times are epoch milliseconds written as text; as numbers the page shows them as Eastern dates.
    const reading = alias === 'updateddate' && typeof value === 'string' && /^\d{12,13}$/.test(value) ? Number(value) : value;
    Object.assign(result, select({ [field]: reading }, [field]));
  }
  return result;
}
function pathArrivals(value: Row | undefined): LatestItem[] | undefined {
  const stations = rows(value?.results);
  if (!stations) return;
  const result: LatestItem[] = [];
  for (const station of stations) {
    const destinations = rows(station.destinations);
    if (!destinations || typeof station.consideredStation !== 'string') return;
    for (const destination of destinations) {
      const messages = rows(destination.messages);
      if (!messages || typeof destination.label !== 'string') return;
      for (const message of messages) result.push(select({
        consideredStation: station.consideredStation, label: destination.label,
        headSign: message.headSign, arrivalTimeMessage: message.arrivalTimeMessage, lastUpdated: message.lastUpdated,
      }, PATH_FIELDS));
    }
  }
  return result;
}
function measure(value: unknown, unit: string): number | undefined {
  const reading = object(value);
  if (typeof reading?.value === 'number' && reading.unitCode === 'wmoUnit:' + unit) return reading.value;
}
function parseRss(text: string): LatestItem[] | undefined {
  return rssItems(text)?.map(row => {
    const item = select(row, RSS_FIELDS);
    const link = row.link && agencyRssLink(decodeEntities(row.link).trim());
    // Omit a URL containing an address even if the address was percent-encoded.
    if (link) {
      try {
        const decoded = decodeURIComponent(link);
        if (decoded.replace(email, '') === decoded && !/%25/i.test(link)) item.link = link;
      } catch { /* The link is malformed. */ }
    }
    return item;
  });
}
const PATH_FIELDS = ['consideredStation', 'label', 'headSign', 'arrivalTimeMessage', 'lastUpdated'];
const OBSERVATION_FIELDS = ['station', 'timestamp', 'textDescription', 'temperature', 'windSpeed', 'visibility'];
/** The fields each parser can show; a restored copy is held to the same list (Codex round 3). */
const SHOWN: Record<Parser, readonly string[]> = {
  rss: [...RSS_FIELDS, 'link'], crossingTimes: CROSSING_FIELDS, alerts: ALERT_FIELDS, incidents: INCIDENT_FIELDS,
  pathArrivals: PATH_FIELDS, nwsAlerts: WEATHER_ALERT_FIELDS, observation: OBSERVATION_FIELDS,
  forecastHourly: [...FORECAST_FIELDS, 'probabilityOfPrecipitation'],
};
function parseJson(source: SourceDefinition, data: unknown): LatestItem[] | undefined {
  const body = object(data);
  switch (source.parser) {
    case 'crossingTimes': return rows(data)?.map(row => select(row, CROSSING_FIELDS, true));
    case 'alerts': return rows(data)?.map(row => select(row, ALERT_FIELDS));
    case 'incidents': return rows(body?.data)?.map(incidents);
    case 'pathArrivals': return pathArrivals(body);
    case 'nwsAlerts': {
      const features = rows(body?.features);
      const properties = features?.map(feature => object(feature.properties));
      if (properties?.every(row => row !== undefined)) return properties.map(row => select(row, WEATHER_ALERT_FIELDS));
      return;
    }
    case 'observation': {
      const row = object(body?.properties);
      if (!row || typeof row.timestamp !== 'string') return;
      return [select({
        station: source.station, timestamp: row.timestamp, textDescription: row.textDescription,
        temperature: measure(row.temperature, 'degC'), windSpeed: measure(row.windSpeed, 'km_h-1'),
        visibility: measure(row.visibility, 'm'),
      }, OBSERVATION_FIELDS)];
    }
    case 'forecastHourly': return rows(object(body?.properties)?.periods)?.slice(0, 12).map(row => ({
      ...select(row, FORECAST_FIELDS),
      ...select({ probabilityOfPrecipitation: measure(row.probabilityOfPrecipitation, 'percent') }, ['probabilityOfPrecipitation']),
    }));
  }
}

/** Use the item's own dated reading when available. Hourly forecast periods are predictions
 * from one reading, so their future start times do not make the reading newer. */
function itemTime(item: LatestItem): number | undefined {
  // The Port Authority sends a separate Eastern calendar date and clock on alerts.
  if (typeof item.SentDate === 'string' && typeof item.SentTime === 'string') {
    const date = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(item.SentDate);
    const time = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?$/i.exec(item.SentTime);
    if (date && time) {
      const hour = time[3] ? Number(time[1]) % 12 + (time[3].toLowerCase() === 'pm' ? 12 : 0) : Number(time[1]);
      return zonedWallTime(Number(date[3]), Number(date[1]), Number(date[2]), hour, Number(time[2]), 'America/New_York');
    }
  }
  for (const [key, value] of Object.entries(item)) {
    if (!['updateddate', 'lastupdated', 'timestamp', 'pubdate', 'sentdate', 'effective', 'startdate'].includes(key.toLowerCase())) continue;
    // Leave time-only values without a date in the feed's order.
    const at = typeof value === 'number' && value >= 1e12 ? value
      : typeof value === 'string' && /\d{4}/.test(value) ? Date.parse(value) : NaN;
    if (Number.isFinite(at)) return at;
  }
}

export function parseLatestReading(name: string, text: string): LatestItem[] | undefined {
  const source = sourcesByName.get(name);
  if (!source) return;
  try {
    const clean = withoutBom(text);
    const items = source.parser === 'rss' ? parseRss(clean) : parseJson(source, JSON.parse(clean));
    if (!items) return;
    const display = items.filter(item => Object.keys(item).length);
    // A nonempty answer with nothing to show (an error record, say) keeps the last good items (CodeRabbit, #482).
    if (items.length && !display.length) return;
    if (display.length <= MAX_ITEMS) return display;
    return display.map(item => ({ item, at: itemTime(item) })).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, MAX_ITEMS).map(({ item }) => item);
  } catch { /* The private collector's acceptance and saved response are independent. */ }
}

type Reading = Pick<LatestSource, 'items' | 'receivedAt' | 'failedAt' | 'lastFailure' | 'omitted'>;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
// A restored copy is checked as strictly as the page checks /v1/latest, so one bad source never blanks the page.
const savedItem = (value: unknown): value is LatestItem => !!object(value)
  && Object.entries(value as Row).every(([key, field]) => /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key)
    && ((typeof field === 'string' && field.length <= 4000) || typeof field === 'boolean' || finite(field)));
const failureCode = (value: unknown) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);

/** Only the newest accepted display reading of each source lives here. No history or I/O: the Worker saves body() as one capped copy. */
export class LatestReadings {
  private readonly readings = new Map<string, Reading>();
  /** Counts changes, so a failed save keeps them pending (see unsaved). */
  private version = 0;
  private savedVersion = 0;

  /**
   * Reads back the copy saved before a restart: the same capped packet /v1/latest serves, so every reading keeps
   * its own receivedAt and the page shows its true age, never a fresh one. Anything unreadable is skipped.
   */
  restore(text: string, now: number): void {
    // A saved time can never be later than now (plus a minute of clock skew): a future time would freeze the source.
    const plausible = (value: unknown): value is number => finite(value) && value > 0 && value <= now + 60_000;
    let packet: unknown;
    try { packet = JSON.parse(text); } catch { return; }
    const sources = object(packet)?.v === 1 ? object(packet)?.sources : undefined;
    if (!Array.isArray(sources)) return;
    for (const value of sources) {
      const source = object(value);
      const name = source?.name;
      const definition = typeof name === 'string' ? sourcesByName.get(name) : undefined;
      if (!source || !definition || this.readings.has(name as string)) continue;
      const { receivedAt, failedAt, lastFailure, omitted, items } = source;
      if (!Array.isArray(items) || !items.every(savedItem) || items.length > MAX_ITEMS) continue;
      // Only the exact fields this source's parser shows, text exactly as the live clean-up leaves it (no markup or
      // email addresses) and only agency links, so a bad copy cannot publish anything the live path would not (Codex round 4).
      const shown = new Set(SHOWN[definition.parser]);
      if (!items.every(item => Object.entries(item).every(([key, field]) => shown.has(key)
        && (typeof field !== 'string' || (key === 'link' ? agencyRssLink(field) === field : cleanText(field) === field))))) continue;
      if (!finite(receivedAt) && !finite(failedAt)) continue;
      // Items come only from a successful reading, so a copy with items but no success time is not one the page made.
      if (items.length && !finite(receivedAt)) continue;
      if ((receivedAt !== undefined && !plausible(receivedAt)) || (failedAt !== undefined && !plausible(failedAt))) continue;
      if (omitted !== undefined && !(Number.isSafeInteger(omitted) && (omitted as number) >= 0)) continue;
      if ((failedAt !== undefined || lastFailure !== undefined) && !(finite(failedAt) && failureCode(lastFailure))) continue;
      this.readings.set(name as string, {
        items, ...(finite(receivedAt) && { receivedAt }),
        ...(finite(failedAt) && failureCode(lastFailure) && { failedAt, lastFailure: lastFailure as string }),
        ...(typeof omitted === 'number' && omitted > 0 && { omitted }),
      });
    }
  }

  /** The change count to pass to saved() once a copy is stored, or undefined when nothing changed since. */
  unsaved(): number | undefined {
    return this.version === this.savedVersion ? undefined : this.version;
  }

  saved(version: number): void {
    this.savedVersion = Math.max(this.savedVersion, version);
  }

  accept(name: string, receivedAt: number, text: string): void {
    const prior = this.readings.get(name);
    if (prior?.receivedAt !== undefined && prior.receivedAt > receivedAt) return;
    const items = parseLatestReading(name, text);
    // An answer with nothing readable keeps the last good items but shows that the last try failed (Greptile, #482).
    if (!items) { this.fail(name, 'unreadable', receivedAt); return; }
    const failure = prior?.failedAt !== undefined && prior.failedAt > receivedAt
      ? { failedAt: prior.failedAt, lastFailure: prior.lastFailure } : {};
    this.readings.set(name, { receivedAt, items, ...failure });
    this.version++;
  }

  fail(name: string, lastFailure: string, failedAt: number): void {
    if (!sourcesByName.has(name)) return;
    const prior = this.readings.get(name) ?? { items: [] };
    if (failedAt < Math.max(prior.receivedAt ?? 0, prior.failedAt ?? 0)) return;
    this.readings.set(name, { ...prior, failedAt, lastFailure });
    this.version++;
  }

  body(at: number): string {
    const packet: LatestResponse = { v: 1, at, sources: definitions.map(({ name, group, agency }) => ({
      name, group, agency, items: [], ...this.readings.get(name),
    })) };
    const encoder = new TextEncoder();
    const body = JSON.stringify(packet);
    let bytes = encoder.encode(body).byteLength;
    if (bytes <= LATEST_MAX_BYTES) return body;

    const oldestFirst = packet.sources.flatMap(source => source.items.map((item, index) => ({
      source, index, item, at: itemTime(item) ?? source.receivedAt ?? 0,
    }))).sort((a, b) => a.at - b.at || b.index - a.index);
    const omitted = new Set<LatestItem>();
    const counts = new Map(packet.sources.map(source => [source.name, source.items.length]));
    // The ,"omitted":N field each truncated source gains counts against the cap too (Neon, #482).
    const omittedField = (count: number) => count ? ',"omitted":'.length + String(count).length : 0;
    for (const { source, item } of oldestFirst) {
      const remaining = counts.get(source.name)! - 1;
      // A reading restored after a restart may already carry its own omitted count (see restore).
      const dropped = (source.omitted ?? 0) + source.items.length - remaining;
      counts.set(source.name, remaining);
      omitted.add(item);
      bytes -= encoder.encode(JSON.stringify(item)).byteLength + (remaining > 0 ? 1 : 0);
      bytes += omittedField(dropped) - omittedField(dropped - 1);
      if (bytes <= LATEST_MAX_BYTES) break;
    }
    for (const source of packet.sources) {
      const kept = source.items.filter(item => !omitted.has(item));
      if (kept.length < source.items.length) source.omitted = (source.omitted ?? 0) + source.items.length - kept.length;
      source.items = kept;
    }
    return JSON.stringify(packet);
  }
}
