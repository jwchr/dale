import type { LatestItem, LatestSource } from '../domain/latestReadings';
import { formatTime12 } from '../domain/time';
import { dataStrings } from './dataStrings';
import type { Lang } from './i18n';

const EASTERN = 'America/New_York';

export function readingAge(source: LatestSource, now: number, lang: Lang): string {
  const s = dataStrings[lang];
  if (source.receivedAt === undefined) return s.noReading;
  return s.updated(Math.max(0, Math.floor((now - source.receivedAt) / 60_000)));
}

export function lastTryFailed(source: LatestSource): boolean {
  return !!source.lastFailure && source.failedAt !== undefined
    && (source.receivedAt === undefined || source.failedAt > source.receivedAt);
}

function minutes(value: LatestItem[string] | undefined): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
}

export function crossingLine(item: LatestItem, lang: Lang): string {
  const s = dataStrings[lang];
  const facility = [item.crossingDisplayName, item.facilityModifier].filter(Boolean).join(' ');
  const directionValue = String(item.travelDirection || item.cardinalDirection || '');
  const directionKey = directionValue.toLowerCase().replace(/[^a-z]/g, '');
  const direction = /^(?:to)?(?:ny|newyork)(?:bound)?$/.test(directionKey) ? s.directions.ny
    : /^(?:to)?(?:nj|newjersey)(?:bound)?$/.test(directionKey) ? s.directions.nj : directionValue;
  let travel = s.timeUnavailable;
  if (item.isCrossingClosed === true || /^(1|true|yes|y)$/i.test(String(item.isCrossingClosed))) travel = s.closed;
  else if (!/^(0|false|no|n)$/i.test(String(item.isDataAvailable))) {
    const current = minutes(item.routeTravelTime), typical = minutes(item.routeTravelTimeHist);
    if (current !== undefined) {
      const n = (value: number) => value.toLocaleString(lang === 'es' ? 'es-US' : 'en-US');
      travel = `${n(current)} min${typical !== undefined ? ` (${s.usually(typical)})` : ''}`;
    }
  }
  return [[facility, direction].filter(Boolean).join(' '), travel].filter(Boolean).join(' · ');
}

const dateFormat = (lang: Lang, timeZone: string) =>
  new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { dateStyle: 'medium', timeZone });
const dates = {
  en: { east: dateFormat('en', EASTERN), wall: dateFormat('en', 'UTC') },
  es: { east: dateFormat('es', EASTERN), wall: dateFormat('es', 'UTC') },
};

/** Dated readings with an offset are instants. A clock without an offset is already Eastern
 * agency wall time, so format its digits without applying the viewer's timezone. */
export function readingTime(value: string | number, lang: Lang): string {
  if (typeof value === 'number') {
    const at = value < 1e12 ? value * 1_000 : value;
    if (at >= 1e12 && at < 8.64e15) return `${dates[lang].east.format(at)} · ${formatTime12(at, EASTERN, lang)}`;
    return String(value);
  }
  const clock = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]m)?$/i.exec(value);
  if (clock) {
    const hour = Number(clock[1]), minute = Number(clock[2]), period = clock[3]?.toLowerCase();
    if (hour < 24 && minute < 60 && (!period || hour >= 1 && hour <= 12)) {
      const hours = period ? hour % 12 + (period === 'pm' ? 12 : 0) : hour;
      return formatTime12(Date.UTC(2026, 0, 1, hours, minute), 'UTC', lang);
    }
  }
  if (/\d:\d{2}/.test(value) && /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC|EST|EDT)$/i.test(value)) {
    const at = Date.parse(value);
    if (Number.isFinite(at)) return `${dates[lang].east.format(at)} · ${formatTime12(at, EASTERN, lang)}`;
  }
  const local = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value);
  if (local) {
    const at = Date.parse(`${local[1]}T${local[2]}Z`);
    if (Number.isFinite(at)) return `${dates[lang].wall.format(at)} · ${formatTime12(at, 'UTC', lang)}`;
  }
  return value;
}
