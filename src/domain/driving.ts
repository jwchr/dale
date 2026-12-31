import type { CrossingId, DriveDirection } from './crossingForecast';
import { alertPostedAt, type LatestItem, type LatestResponse } from './latestReadings';
import { agencyTime, crossingRows, cut, otherStateAgency, sourceReading } from './stormCenter';
import { TUNNEL_MAX_AGE_MS } from './tripNotices';
import { localYmd, parseYmd, zonedWallTime } from './time';

const EASTERN = 'America/New_York';

export type Pace = 'jammed' | 'slow' | 'moving';
export interface Crossing {
  id: CrossingId;
  closed: boolean;
  /** When a closed level opens again, still to come, if Port Authority's message says ("until 5am"). */
  until?: number;
  /** Port Authority's minutes for the whole stretch; undefined without a current reading. */
  minutes?: number;
  usual?: number;
  mph?: number;
  pace?: Pace;
  /** Port Authority's own clock on the reading, like "5:33 PM". */
  at?: string;
}
export type DriveRoad = 'I-80' | 'I-95' | 'GW Bridge' | 'Henry Hudson' | 'FDR' | 'Harlem River Dr' | 'Route 495' | 'Lincoln Tunnel';
export interface DriveReport {
  /** One of a kind among the reports shown. */
  id: string;
  source: '511NJ' | 'Port Authority';
  road: DriveRoad;
  /** The agency's own words, without the agency's name in front or what the road, the backup and the lanes already say. */
  text: string;
  /** What 511NJ calls it: "Delays", "Crash", "Construction". */
  kind: string;
  /** The backup's length when the agency gives one, like "2 1/2". */
  miles?: string;
  /** The bridge approach runs as two roads: "local" feeds the lower level, "express" the upper. */
  lanes?: 'local' | 'express';
  posted?: number;
  /** Where 511NJ puts it on the map. */
  spot?: [lat: number, lon: number];
}

const REPORT_AGE_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const ALERT_AGE_MS = 3 * 60 * 60_000;
/** Port Authority says once, in the evening, that a level is closed until 5 AM, and its crossing times then only stop: they never say closed (seen Dec 29 to 31, 2026). */
const CLOSED_AGE_MS = 12 * 60 * 60_000;
/** I-80 crosses the whole state; west of Exit 52 a backup is another trip's. */
const FIRST_I80_EXIT = 52;
/** I-95 between I-80 and the bridge. Everything south of I-80 is on the way to somewhere else. */
const BRIDGE_TOWNS = /\((?:Teaneck|Leonia|Englewood|Fort Lee)\b/i;

const ROADS: { road: DriveRoad; name: RegExp; ny: string; near?: (text: string) => boolean }[] = [
  { road: 'I-80', name: /^I-80\b/i, ny: 'eastbound', near: text => {
    const exits = [...text.matchAll(/\bExit (\d+)/gi)].map(([, exit]) => Number(exit));
    return !exits.length || Math.max(...exits) >= FIRST_I80_EXIT;
  } },
  { road: 'I-95', name: /^(?:New Jersey Turnpike\/)?I-95\b/i, ny: 'northbound', near: text => BRIDGE_TOWNS.test(text) },
  { road: 'GW Bridge', name: /^George Washington Bridge\b/i, ny: 'eastbound' },
  { road: 'Henry Hudson', name: /^(?:NY 9A\b.*)?Henry Hudson P/i, ny: 'southbound' },
  { road: 'FDR', name: /^(?:FDR|Franklin D)/i, ny: 'southbound' },
  { road: 'Harlem River Dr', name: /^Harlem River Dr/i, ny: 'southbound' },
  { road: 'Route 495', name: /^NJ 495\b/i, ny: 'eastbound' },
  { road: 'Lincoln Tunnel', name: /^Lincoln Tunnel\b/i, ny: 'eastbound' },
];
const OPPOSITE: Record<string, string> = { eastbound: 'westbound', northbound: 'southbound', southbound: 'northbound' };

const positive = (value: LatestItem[string] | undefined) => {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
};
const paceOf = (mph: number): Pace => mph < 15 ? 'jammed' : mph < 30 ? 'slow' : 'moving';

function crossing(id: CrossingId, item: LatestItem | undefined): Crossing {
  if (!item) return { id, closed: false };
  const at = typeof item.timeStamp === 'string' ? item.timeStamp : undefined;
  if (item.isCrossingClosed === true) return { id, closed: true, at };
  const mph = positive(item.routeSpeed);
  return { id, closed: false, minutes: positive(item.routeTravelTime), usual: positive(item.routeTravelTimeHist), mph, pace: mph === undefined ? undefined : paceOf(mph), at };
}

const tidy = (text: string) => text.replace(/\s+/g, ' ').trim();

/** "Delays on I-95 local lanes northbound A to B all lanes open to traffic 3 mile delay due to volume" says only where: "A to B". Anything else stays whole. */
const backupStretch = (words: string) =>
  /^Delays on .*?\b(?:north|south|east|west)bound,? (?:from )?(.+? to .+?),? all lanes open(?: to traffic)?(?: [\d/ ]+ mile delay)?(?: due to volume)?\.?$/i.exec(words)?.[1];

const spotOf = (point: LatestItem[string] | undefined): DriveReport['spot'] => {
  const [lat, lon] = typeof point === 'string' ? point.split(' ').map(Number) : [];
  return Number.isFinite(lat) && Number.isFinite(lon) ? [lat!, lon!] : undefined;
};

/** `timed` holds the crossings with a live time, which is newer than a posted delay there. */
function roadReports(data: LatestResponse, direction: DriveDirection, now: number, timed: ReadonlySet<DriveRoad>) {
  const feeds = ['activeIncidents', 'activeCongestion', 'activeConstruction'].map(name => sourceReading(data, name, now, REPORT_AGE_MS));
  const reports: DriveReport[] = [], seen = new Set<string>();
  for (const feed of feeds) {
    if (feed.state !== 'current') continue;
    for (const { title, description, pubDate, point } of feed.source?.items ?? []) {
      if (typeof title !== 'string' || typeof description !== 'string' || otherStateAgency.test(description) && /^\s*Conn/i.test(description)) continue;
      const [heading = '', kind = ''] = tidy(title).split(/ ?: /, 2);
      const road = ROADS.find(({ name }) => name.test(heading));
      if (!road || road.near && !road.near(description)) continue;
      const bound = direction === 'ToNY' ? road.ny : OPPOSITE[road.ny]!;
      if (!heading.toLowerCase().includes(bound) && !/both directions/i.test(heading)) continue;
      // Truck rules are not for a car.
      if (/^truck/i.test(kind) || timed.has(road.road) && /^delays?$/i.test(kind)) continue;
      const posted = agencyTime(pubDate);
      // Work can go on for months and still be in the way; a closed ramp in town is not, for a car going through.
      if (posted !== undefined && now - posted > DAY_MS && (!/^construction$/i.test(kind) || /\bramp\b/i.test(description))) continue;
      const words = tidy(description).replace(/^[^:]{2,40}: /, '');
      if (seen.has(words)) continue;
      seen.add(words);
      const lanes = /\b(local|express) lanes\b/i.exec(words)?.[1]?.toLowerCase() as DriveReport['lanes'];
      reports.push({ id: words, source: '511NJ', road: road.road, text: backupStretch(words) ?? words, kind, miles: /(\d+(?: \d\/\d)?|\d\/\d) mile (?:delay|backup)/i.exec(words)?.[1], lanes, posted, spot: spotOf(point) });
    }
  }
  return { reports, unavailable: feeds.some(feed => feed.state !== 'current'), cut: feeds.some(cut) };
}

/** "The GWB Lower to NY is closed until 5am for roadwork." Never "will be closed". */
const IS_CLOSED = /\b(?:(?:GWB|George Washington Bridge)(?: (Upper|Lower)(?: (?:and|&) (?:Upper|Lower))?)?|(Upper|Lower))(?: Levels?)? (?:in)?to (NY|NJ|New York|New Jersey) (?:is|are) closed\b/gi;

/** Who a closure is for, read right after "closed", when it is not for cars: "to buses", "to all vehicles over 10 tons", never the "disabled truck" that caused it. */
const NOT_CARS = /^ to (?!(?:all )?(?:traffic|vehicles)\b)|(?<!\bdue )\b(?:to|for) (?:all |any )?(?:(?:large |heavy )?(?:tractor[- ])?(?:trucks|trailers)|commercial|oversized?|over-?(?:size|width|height|weight)|wide|vehicles (?:weighing )?(?:over|above|more than|wider|taller|higher|longer|heavier))\b|\bexcept (?:for )?(?:passenger )?(?:cars|vehicles|autos)\b/i;
const DAY_NEXT = /^,? ?(?:on|next|the next|tomorrow|(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?)(?:day)?|\d\S*)\b/i;

/** The levels one message closes this way over the bridge: it can name both levels, or each way over, in one go. */
function closedLevels(text: string, direction: DriveDirection): ('upper' | 'lower')[] {
  const found = [...text.matchAll(IS_CLOSED)];
  return found.filter(({ 0: words, 3: to, index }, i) => /^n(?:y|ew york)$/i.test(to!) === (direction === 'ToNY')
    && !NOT_CARS.test(text.slice(index + words.length, found[i + 1]?.index).split(/(?<!\b[ap]\.m)[.;] /i)[0]!)).flatMap(([words, bridge, level]) => {
    const one = (bridge ?? level)?.toLowerCase() as 'upper' | 'lower' | undefined;
    return !one || / (?:and|&) /i.test(words) ? ['upper' as const, 'lower' as const] : [one];
  });
}

/** The next time after the message that the clock in New York reads its "until 5am". One with a day beside it, or two of them, is not guessed at. */
function closedUntil(text: string, posted: number): number | undefined {
  const [end, another] = [...text.matchAll(/\buntil (\d{1,2})(?::(\d{2}))? ?([ap])\.?m\b\.?/gi)];
  if (!end || another || DAY_NEXT.test(text.slice(end.index + end[0].length)) || +end[1]! < 1 || +end[1]! > 12 || +(end[2] ?? 0) > 59) return;
  const [y, m, d] = parseYmd(localYmd(posted, EASTERN));
  return [0, 1].map(more => zonedWallTime(y, m, d + more, +end[1]! % 12 + (end[3]!.toLowerCase() === 'p' ? 12 : 0), +(end[2] ?? 0), EASTERN)).find(at => at > posted);
}

/** Port Authority's open messages for the bridge that say more than "heavy traffic": the live minutes already say that. */
function bridgeAlerts(data: LatestResponse, direction: DriveDirection, now: number): DriveReport[] | undefined {
  const feed = sourceReading(data, 'crossingAlerts', now, REPORT_AGE_MS);
  if (feed.state !== 'current') return;
  const way = direction === 'ToNY' ? /\b(?:in)?to (?:NY|New York)\b/i : /\b(?:in)?to (?:NJ|New Jersey)\b/i;
  return (feed.source?.items ?? []).flatMap(item => {
    const { SentMessage, state } = item;
    if (state !== 'Open' || typeof SentMessage !== 'string' || !/\b(?:GWB|George Washington Bridge)\b/i.test(SentMessage) || !way.test(SentMessage)) return [];
    if (/heavy (?:traffic )?volumes?|heavy traffic|congestion/i.test(SentMessage) && !/clos|block|crash|accident|incident|disabled|stalled|construction|restrict|suspend|detour/i.test(SentMessage)) return [];
    const posted = alertPostedAt(item);
    if (posted === undefined || now - posted > (closedLevels(SentMessage, direction).length ? CLOSED_AGE_MS : ALERT_AGE_MS)) return [];
    return [{ id: tidy(SentMessage), source: 'Port Authority' as const, road: 'GW Bridge' as const, text: tidy(SentMessage).replace(/ ?Updates are posted when situations change\.?$/i, ''), kind: '', posted }];
  });
}

/** Everything the Car tab shows for one way over the river. */
export function drivingNow(data: LatestResponse, direction: DriveDirection, now: number, minuteOfDay: number) {
  const reading = sourceReading(data, 'crossingTimes', now, TUNNEL_MAX_AGE_MS);
  const rows = crossingRows(reading, now, minuteOfDay).filter(row => row.direction === direction);
  const at = (id: CrossingId) => crossing(id, rows.find(row => row.id === id)?.item);
  const alerts = bridgeAlerts(data, direction, now);
  const level = (id: 'upper' | 'lower'): Crossing => {
    const live = at(id), message = (alerts ?? []).filter(({ text }) => closedLevels(text, direction).includes(id)).sort((a, b) => b.posted! - a.posted!)[0];
    const until = message && closedUntil(message.text, message.posted!);
    // Cars that are timed across an hour later say it has opened again, whatever message was left up.
    return message && (live.minutes === undefined || now - message.posted! < 60 * 60_000) ? { id, closed: true, until: until !== undefined && until > now ? until : undefined, at: live.at } : live;
  };
  const upper = level('upper'), lower = level('lower'), lincoln = at('lincoln');
  const roads = roadReports(data, direction, now, new Set<DriveRoad>([
    ...(upper.minutes !== undefined && lower.minutes !== undefined ? ['GW Bridge' as const] : []), ...(lincoln.minutes !== undefined ? ['Lincoln Tunnel' as const] : [])]));
  const order: DriveRoad[] = direction === 'ToNY' ? ['I-80', 'I-95', 'GW Bridge', 'Henry Hudson', 'Harlem River Dr', 'FDR'] : ['FDR', 'Harlem River Dr', 'Henry Hudson', 'GW Bridge', 'I-95', 'I-80'];
  const all = [...alerts ?? [], ...roads.reports];
  /** A difference of a minute is noise, so neither level is called faster. */
  const faster = upper.minutes !== undefined && lower.minutes !== undefined && Math.abs(upper.minutes - lower.minutes) >= 2
    ? upper.minutes < lower.minutes ? 'upper' as const : 'lower' as const : undefined;
  return {
    upper, lower, faster, lincoln, holland: at('holland'),
    /** Without every message and with no minutes, nothing says whether a level is open. */
    closuresKnown: !!alerts && !cut(sourceReading(data, 'crossingAlerts', now, REPORT_AGE_MS)) || [upper, lower].every(({ closed, minutes }) => closed || minutes !== undefined),
    /** In the order the car meets them. */
    reports: order.flatMap(road => all.filter(report => report.road === road)),
    lincolnReports: all.filter(report => report.road === 'Route 495' || report.road === 'Lincoln Tunnel'),
    /** Any of the four feeds: with one silent, an empty list is not "no crashes posted". */
    reportsUnavailable: roads.unavailable || !alerts, reportsCut: roads.cut,
  };
}
