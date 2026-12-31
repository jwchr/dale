import { agencyRssLink, LATEST_MAX_ITEMS, type LatestGroup, type LatestItem, type LatestResponse, type LatestSource } from '../src/domain/latestReadings';
import { livePathUntil, parseLivePath, type LivePathReading } from '../src/domain/livePath';
import { readPathArrivals } from './live-path';
import { rssItems } from './latest-rss';
import { TRAFFIC_SOURCES, withoutBom } from './traffic-archive';
import { ALERTS, ROTATION, weatherSourceName } from './weather-archive';

export const LATEST_MAX_BYTES = 512 * 1024;
const MAX_TEXT = 600;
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
      }, ['consideredStation', 'label', 'headSign', 'arrivalTimeMessage', 'lastUpdated']));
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
    // Where 511NJ puts the event on its own map: "40.85 -73.96".
    const point = /^\s*(-?\d{1,2}\.\d+)\s+(-?\d{1,3}\.\d+)\s*$/.exec(row['georss:point'] ?? '');
    if (point) item.point = `${Number(point[1]).toFixed(5)} ${Number(point[2]).toFixed(5)}`;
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
      }, ['station', 'timestamp', 'textDescription', 'temperature', 'windSpeed', 'visibility'])];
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
  // The Port Authority sends a separate date and clock on alerts, in UTC: on Dec 28, 2026 the PATH alert that opens
  // "10:47 AM:" was stamped 15:47:58.
  if (typeof item.SentDate === 'string' && typeof item.SentTime === 'string') {
    const date = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(item.SentDate);
    const time = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i.exec(item.SentTime);
    if (date && time) {
      const hour = time[4] ? Number(time[1]) % 12 + (time[4].toLowerCase() === 'pm' ? 12 : 0) : Number(time[1]);
      const parts = [Number(date[3]), Number(date[1]) - 1, Number(date[2]), hour, Number(time[2]), Number(time[3] ?? 0)] as const;
      const at = new Date(Date.UTC(...parts));
      // A garbled stamp such as 02/31 or 25:00 rolls over into a later time and would pass for the newest item: it has no time.
      const same = [at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds()]
        .every((part, n) => part === parts[n]) && (!time[4] || (Number(time[1]) >= 1 && Number(time[1]) <= 12));
      return same ? at.getTime() : undefined;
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

function parseReading(name: string, text: string): { items: LatestItem[]; omitted?: number } | undefined {
  const source = sourcesByName.get(name);
  if (!source) return;
  try {
    const clean = withoutBom(text);
    const items = source.parser === 'rss' ? parseRss(clean) : parseJson(source, JSON.parse(clean));
    if (!items) return;
    const display = items.filter(item => Object.keys(item).length);
    // A nonempty answer with nothing to show (an error record, say) keeps the last good items (CodeRabbit, #482).
    if (items.length && !display.length) return;
    if (display.length <= LATEST_MAX_ITEMS) return { items: display };
    const newest = display.map(item => ({ item, at: itemTime(item) })).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return { items: newest.slice(0, LATEST_MAX_ITEMS).map(({ item }) => item), omitted: display.length - LATEST_MAX_ITEMS };
  } catch { /* The private collector's acceptance and saved response are independent. */ }
}

export function parseLatestReading(name: string, text: string): LatestItem[] | undefined {
  return parseReading(name, text)?.items;
}

type Reading = Pick<LatestSource, 'items' | 'receivedAt' | 'failedAt' | 'lastFailure' | 'omitted'>;
/** One feed's last raw answer and last failure, kept in private Durable Object storage so a restart can rebuild its reading. */
export interface SavedReading { receivedAt?: number; text?: string; failedAt?: number; lastFailure?: string; path?: LivePathReading }
export const SAVED_PREFIX = 'latest-raw:';
const PATH_SOURCE = 'pathArrivals';
export const PATH_CHECKPOINT_KEY = SAVED_PREFIX + PATH_SOURCE;
/**
 * Durable Object storage takes at most 2 MB in one value, and stores a string with any non-Latin-1 character at two
 * bytes per character, so 750,000 characters is at most 1.5 MB whatever the text (CodeRabbit on #530).
 */
const MAX_SAVED_TEXT = 750_000;
/** All saved answers together, in UTF-16 code units (about 8 MB of memory), well inside the 128 MB isolate (Codex on #530). */
export const MAX_TOTAL_SAVED_TEXT = 4_000_000;
/** The storage key of every feed's saved answer, read back once at startup. */
export const savedKeys = () => definitions.map(({ name }) => SAVED_PREFIX + name);
/** An unchanged answer still refreshes its saved time this often, so a restored age is at most this much too old. */
export const SAVED_REFRESH_MS = 10 * 60_000;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Only the newest accepted display reading of each source lives here; the Worker saves each feed's last raw answer. */
export class LatestReadings {
  private readonly readings = new Map<string, Reading>();
  private readonly saved = new Map<string, SavedReading>();
  private path?: LivePathReading;
  get pathReading() { return this.path; }
  /** Feeds whose saved copy is behind, each with the change count it was last marked at. */
  private readonly pending = new Map<string, number>();
  private version = 0;
  private readonly lastSaved = new Map<string, SavedReading>();
  private savedText = 0;

  constructor(private readonly stopped?: (reason: 'payload-limit' | 'storage-limit', at: number) => void) {}

  /**
   * Rebuilds readings from the raw answers saved before a restart, through the same parser a live answer takes, so a
   * restored reading can only be one the live path would show. Each keeps its own time, so the page shows its true age.
   */
  restore(entries: Map<string, unknown>, now: number): void {
    // A saved time later than now (the clock moved back) is skipped: it would block newer answers and look too fresh.
    const plausible = (value: unknown): value is number => finite(value) && value > 0 && value <= now;
    for (const [key, value] of entries) {
      const name = key.slice(SAVED_PREFIX.length);
      if (!key.startsWith(SAVED_PREFIX) || !sourcesByName.has(name) || !value || typeof value !== 'object') continue;
      const { receivedAt, text, failedAt, lastFailure, path } = value as Record<string, unknown>;
      if (name === PATH_SOURCE) {
        // Old copies contain the original seconds. New copies also preserve the last good
        // projection if a later raw answer passes the Data page's looser display checks.
        if (Object.hasOwn(value, 'path')) {
          const packet = parseLivePath(path);
          if (packet?.state === 'live' && plausible(packet.receivedAt)) this.path = packet;
        } else if (typeof text === 'string' && text.length <= MAX_SAVED_TEXT && plausible(receivedAt)) {
          this.acceptPath(receivedAt, text);
        }
      }
      if (typeof text === 'string' && plausible(receivedAt)) this.accept(name, receivedAt, text, true);
      if (typeof lastFailure === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(lastFailure) && plausible(failedAt)) this.fail(name, lastFailure, failedAt);
      this.lastSaved.set(name, { ...this.saved.get(name) });
    }
    this.pending.clear();
  }

  /** The saved copies that are behind, keyed for storage, with the change count to pass to stored(). */
  unsaved(): { version: number; entries: Record<string, SavedReading> } | undefined {
    if (!this.pending.size) return;
    const entries: Record<string, SavedReading> = {};
    for (const name of this.pending.keys()) {
      const value = this.saved.get(name)!;
      entries[SAVED_PREFIX + name] = name === PATH_SOURCE && this.path ? { ...value, path: this.path } : value;
    }
    return { version: this.version, entries };
  }

  pathCheckpoint(): SavedReading | undefined {
    const stored = this.lastSaved.get(PATH_SOURCE);
    // A spare write refreshes only the PATH projection. The Data page's saved age is unchanged.
    if (stored && this.path) return { ...stored, path: this.path };
  }

  /** Marks the copies passed in that version as stored; a feed that changed again since stays pending. */
  stored(version: number, entries: Record<string, SavedReading>): void {
    for (const key of Object.keys(entries)) {
      const name = key.slice(SAVED_PREFIX.length);
      if ((this.pending.get(name) ?? Infinity) <= version) { this.pending.delete(name); this.lastSaved.set(name, entries[key]!); }
    }
  }

  private remember(name: string, next: SavedReading): void {
    this.savedText += (next.text?.length ?? 0) - (this.saved.get(name)?.text?.length ?? 0);
    this.saved.set(name, next);
    const last = this.lastSaved.get(name);
    // Write when the answer or failure changed, or a saved time is getting old; an identical poll otherwise waits.
    const near = (a?: number, b?: number) => a === b || (a !== undefined && b !== undefined && a - b < SAVED_REFRESH_MS);
    const same = last && last.text === next.text && last.lastFailure === next.lastFailure
      && near(next.receivedAt, last.receivedAt) && near(next.failedAt, last.failedAt);
    // A write still in flight may carry an older copy (a failure that has since cleared), so a reading that
    // matches the last stored one still moves the change count while one is pending (Neon on #530).
    if (same && !this.pending.has(name)) return;
    this.pending.set(name, ++this.version);
  }

  private acceptPath(receivedAt: number, text: string): void {
    try {
      const path = readPathArrivals(JSON.parse(withoutBom(text)), receivedAt);
      // PATH sometimes answers with an older board than a minute ago, so the newer board wins, not the later answer.
      if (path && (!this.path || livePathUntil(path) >= livePathUntil(this.path))) this.path = path;
    } catch { /* The archive and the Data page have their own checks. */ }
  }

  accept(name: string, receivedAt: number, text: string, restoring = false): void {
    if (name === PATH_SOURCE && !restoring) this.acceptPath(receivedAt, text);
    const prior = this.readings.get(name);
    if (prior?.receivedAt !== undefined && prior.receivedAt > receivedAt) return;
    const reading = parseReading(name, text);
    // An answer with nothing readable keeps the last good items but shows that the last try failed (Greptile, #482).
    if (!reading) { this.fail(name, 'unreadable', receivedAt); return; }
    const failure = prior?.failedAt !== undefined && prior.failedAt > receivedAt
      ? { failedAt: prior.failedAt, lastFailure: prior.lastFailure } : {};
    this.readings.set(name, { receivedAt, ...reading, ...failure });
    // A very large answer (over 750,000 characters), or one past the total for all feeds, is not saved; after a restart that feed waits for its
    // next answer, as before.
    const room = MAX_TOTAL_SAVED_TEXT - this.savedText + (this.saved.get(name)?.text?.length ?? 0);
    const fits = text.length <= Math.min(MAX_SAVED_TEXT, room);
    if (!fits && !restoring) this.stopped?.(text.length > MAX_SAVED_TEXT ? 'payload-limit' : 'storage-limit', receivedAt);
    this.remember(name, { receivedAt, ...(fits && { text }), ...failure });
  }

  fail(name: string, lastFailure: string, failedAt: number): void {
    if (!sourcesByName.has(name)) return;
    const prior = this.readings.get(name) ?? { items: [] };
    if (failedAt < Math.max(prior.receivedAt ?? 0, prior.failedAt ?? 0)) return;
    this.readings.set(name, { ...prior, failedAt, lastFailure });
    this.remember(name, { ...this.saved.get(name), failedAt, lastFailure });
  }

  body(at: number): string {
    let omittedRows = 0;
    const sources = definitions.map(({ name, group, agency }) => {
      const { omitted = 0, ...reading } = this.readings.get(name) ?? {};
      omittedRows += omitted;
      return { name, group, agency, items: [], ...reading };
    });
    // Source-level counts already drive the page's size warning. The new row-cap total is for health checks.
    const packet: LatestResponse = { v: 1, at, sources, ...(omittedRows > 0 && { omitted: omittedRows }) };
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
      const dropped = source.items.length - remaining;
      counts.set(source.name, remaining);
      omitted.add(item);
      bytes -= encoder.encode(JSON.stringify(item)).byteLength + (remaining > 0 ? 1 : 0);
      bytes += omittedField(dropped) - omittedField(dropped - 1);
      if (bytes <= LATEST_MAX_BYTES) break;
    }
    for (const source of packet.sources) {
      const kept = source.items.filter(item => !omitted.has(item));
      if (kept.length < source.items.length) source.omitted = source.items.length - kept.length;
      source.items = kept;
    }
    return JSON.stringify(packet);
  }
}
