import { isCommuteTown } from '../data/commuteTowns';
import { LATEST_MAX_ITEMS, type LatestItem, type LatestResponse, type LatestSource } from './latestReadings';
import { crossingReading, TUNNEL_MAX_AGE_MS } from './tripNotices';

const MAX_AGE_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const AREAS = {
  Bergen: ['Bergen, NJ', 'Western Bergen', 'Eastern Bergen'],
  Passaic: ['Passaic, NJ', 'Western Passaic', 'Eastern Passaic'],
  Essex: ['Essex, NJ', 'Western Essex', 'Eastern Essex'],
  Hudson: ['Hudson, NJ', 'Hudson'],
  Manhattan: ['New York (Manhattan), NY', 'New York, NY', 'New York (Manhattan)'],
} as const;
type Area = keyof typeof AREAS;
const countyOrder = Object.keys(AREAS) as Area[];
const severityOrder = ['Extreme', 'Severe', 'Moderate', 'Minor'];
const severityRank = (severity: string) => {
  const rank = severityOrder.indexOf(severity);
  return rank === -1 ? severityOrder.length : rank;
};
const corridorPlace = /\b(?:Lincoln Tunnel|Holland Tunnel|George Washington Bridge|Port Authority Bus Terminal)\b|\(\s*Manhattan\s*\)/i;

// 511NJ passes on its neighbors' reports, and they have a Harrison, a Fairfield and a Newark of their own.
export const otherStateAgency = /^\s*(?:NYS|NYC|Conn|Penn|DelDOT)/i;

type ReadingState = 'current' | 'old' | 'none';
interface SourceReading {
  state: ReadingState;
  source?: LatestSource;
  ageMs?: number;
}

interface StormAlert {
  event: string;
  counties: Area[];
  expires?: number;
  effective?: number;
  severity: string;
  areaCut: boolean;
  count: number;
}

export interface RoadReport {
  title: string;
  description: string;
  posted?: number;
}

export function sourceReading(data: LatestResponse, name: string, now: number, maxAge: number): SourceReading {
  const source = data.sources.find(entry => entry.name === name);
  const receivedAt = source?.receivedAt;
  if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt)) return { state: 'none', source };
  const ageMs = Math.max(0, now - receivedAt);
  return { state: ageMs <= maxAge ? 'current' : 'old', source, ageMs };
}

/** Whether rows may be missing, so an empty list cannot be called all clear. */
export const cut = ({ source }: SourceReading) => !!source && (!!source.omitted || source.items.length >= LATEST_MAX_ITEMS);

/** NWS and RSS times carry a zone. An undated or unreadable time cannot establish an age. */
export function agencyTime(value: LatestItem[string] | undefined): number | undefined {
  if (typeof value !== 'string' || !/\d:\d{2}/.test(value) || !/(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC|EST|EDT)$/i.test(value.trim())) return;
  const at = Date.parse(value);
  if (Number.isFinite(at)) return at;
}

function weatherAlerts(items: readonly LatestItem[], now: number): StormAlert[] {
  const alerts = new Map<string, StormAlert>();
  for (const { event, headline, areaDesc, effective, expires, severity } of items) {
    if (typeof event !== 'string' || !event.trim() || typeof areaDesc !== 'string') continue;
    const until = agencyTime(expires);
    if (until !== undefined && until <= now) continue;

    const areas = new Set(areaDesc.split(';').map(area => area.trim()));
    if (typeof headline === 'string' && /\bNWS (?:Burlington VT|Albany NY)$/.test(headline.trim())) {
      areas.delete('Western Essex');
      areas.delete('Eastern Essex');
    }
    const counties = countyOrder.filter(county => AREAS[county].some(area => areas.has(area)));
    const areaCut = counties.length === 0 && areaDesc.length === 600;
    if (!counties.length && !areaCut) continue;

    const start = agencyTime(effective);
    const level = typeof severity === 'string' ? severity : '';
    const alert = alerts.get(event);
    if (!alert) {
      alerts.set(event, { event, counties, expires: until, effective: start, severity: level, areaCut, count: 1 });
      continue;
    }
    alert.counties = countyOrder.filter(county => alert.counties.includes(county) || counties.includes(county));
    if (until !== undefined && (alert.expires === undefined || until > alert.expires)) alert.expires = until;
    if (start !== undefined && (alert.effective === undefined || start < alert.effective)) alert.effective = start;
    if (severityRank(level) < severityRank(alert.severity)) alert.severity = level;
    alert.areaCut ||= areaCut;
    alert.count++;
  }
  return [...alerts.values()].sort((a, b) => severityRank(a.severity) - severityRank(b.severity)
    || (a.effective ?? Infinity) - (b.effective ?? Infinity));
}

const crossings = [
  { id: 'lincoln', name: 'Lincoln Tunnel', level: '' },
  { id: 'holland', name: 'Holland Tunnel', level: '' },
  { id: 'upper', name: 'George Washington Bridge', level: 'Upper' },
  { id: 'lower', name: 'George Washington Bridge', level: 'Lower' },
] as const;
const directions = [{ id: 'ToNY', name: 'newyork', short: 'ny' }, { id: 'ToNJ', name: 'newjersey', short: 'nj' }] as const;

export function crossingRows(reading: SourceReading, now: number, minuteOfDay: number) {
  return crossings.flatMap(({ id, name, level }) => directions.map(direction => ({
    id, direction: direction.id,
    item: reading.state === 'current' ? crossingReading(reading.source, now, minuteOfDay, item => {
      const heading = String(item.crossingDisplayName ?? '').trim().toLowerCase();
      const facility = name.toLowerCase();
      const deck = level.toLowerCase();
      const modifier = String(item.facilityModifier ?? '').trim().toLowerCase();
      const matches = level
        ? [facility, 'gwb'].some(bridge => heading === bridge
          ? [deck, `${deck} level`].includes(modifier)
          : [`${bridge} ${deck}`, `${bridge} ${deck} level`, `${bridge} (${deck})`].includes(heading))
        : heading === facility;
      const bound = String(item.travelDirection ?? '').toLowerCase().replace(/[^a-z]/g, '').replace(/^to|bound$/g, '');
      return matches && (bound === direction.short || bound === direction.name);
    }) : undefined,
  })));
}

function roadReports(reading: SourceReading, now: number, weather: boolean): RoadReport[] {
  if (reading.state !== 'current') return [];
  const reports: RoadReport[] = [];
  for (const { title, description, pubDate } of reading.source?.items ?? []) {
    if (typeof title !== 'string' || !title.trim()) continue;
    const text = typeof description === 'string' ? description : '';
    const posted = agencyTime(pubDate);
    if (!weather && posted !== undefined && now - posted > DAY_MS) continue;
    const towns = otherStateAgency.test(text) ? [] : [...text.matchAll(/\(([^()]+)\)/g)];
    if (corridorPlace.test(`${title} ${text}`) || towns.some(([, name]) => isCommuteTown(name!))) {
      reports.push({ title, description: text, posted });
    }
  }
  return reports.sort((a, b) => (b.posted ?? -Infinity) - (a.posted ?? -Infinity));
}

export function stormCenter(data: LatestResponse, now: number, minuteOfDay: number) {
  const weather = sourceReading(data, 'nws-alerts', now, MAX_AGE_MS);
  const crossing = sourceReading(data, 'crossingTimes', now, TUNNEL_MAX_AGE_MS);
  const weatherRoads = sourceReading(data, 'activeWeather', now, MAX_AGE_MS);
  const incidents = sourceReading(data, 'activeIncidents', now, MAX_AGE_MS);
  const sources = [weatherRoads, incidents] as const;
  const roadsState = sources.some(reading => reading.state === 'current') ? 'current'
    : sources.some(reading => reading.state === 'old') ? 'old' : 'none';
  const reports = [...roadReports(weatherRoads, now, true), ...roadReports(incidents, now, false)];
  const seen = new Set<string>();
  return {
    weather: { ...weather, omitted: cut(weather), items: weather.state === 'current' ? weatherAlerts(weather.source?.items ?? [], now) : [] },
    crossings: { ...crossing, items: crossingRows(crossing, now, minuteOfDay) },
    roads: {
      state: roadsState, sources, omitted: sources.some(cut),
      items: reports.filter(({ title, description }) => {
        const key = JSON.stringify([title.trim(), description.trim()]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    },
  };
}
