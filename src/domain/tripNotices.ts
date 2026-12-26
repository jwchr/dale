import { alightableIndex, boardIndex, canBoardAt } from './place';
import { addDays } from './time';
import type { LatestItem, LatestResponse, LatestSource } from './latestReadings';
import { agencyRssLink } from './latestReadings';
import type { Dataset } from './types';

/** How long a "stop moved, effective ..." notice stays news on the main page. The Saved data page keeps all of them. */
const EFFECTIVE_DAYS = 30;
/** NJ Transit's list is polled about every 15 minutes, so a reading older than this no longer says what is posted. */
const NOTICES_MAX_AGE_MS = 6 * 60 * 60_000;
/** Port Authority's crossing times move with traffic: an older reading is left out, never shown as the time now. */
export const TUNNEL_MAX_AGE_MS = 15 * 60_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export interface TripNotice {
  /** NJ Transit's own words, never rewritten. */
  text: string;
  /** The rider's lines this notice names, in schedule order. */
  lines: string[];
  link?: string;
  /** YYYYMMDD NJ Transit posted it, when it says so. */
  posted?: string;
  detour: boolean;
}

/** NJ Transit posts a notice under the line's number alone: the 165P, 165R and 165T are all "BUS 165". */
const lineNumber = (shortName: string) => /^\d+/.exec(shortName)?.[0] ?? shortName;

/** The line numbers that carry a rider from the first stop to the second. A saved trip with no route list takes any line. */
export function tripLines(ds: Dataset, routeIds: readonly string[], fromStopId: string, toStopId: string): string[] {
  const names = new Map(ds.routes.map(route => [route.id, lineNumber(route.shortName)]));
  const lines = new Set<string>();
  for (const pattern of ds.patterns) {
    const line = names.get(pattern.routeId);
    if (!line || lines.has(line) || (routeIds.length && !routeIds.includes(pattern.routeId))) continue;
    const board = boardIndex(ds, pattern, fromStopId);
    if (board >= 0 && canBoardAt(ds, pattern, board) && alightableIndex(ds, pattern, toStopId, board + 1) >= 0) lines.add(line);
  }
  return [...lines].sort((a, b) => Number(a) - Number(b));
}

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
/** The words and signs that lead to a last day. One list, so a range that counts as an end date is always read whole. */
const TO = 'to|thru|through|until|[-–—]';
const NOT_CLOCK = String.raw`(?!\s*(?::|[ap]\.?m))`;
const MONTH_DAYS = new RegExp(String.raw`\b(${MONTH}) (\d{1,2}\b(?:\s*(?:${TO}|[,&]|and)\s*\d{1,2}\b${NOT_CLOCK})*)(?:,? (\d{4})\b)?`, 'gi');

const dayNumber = (ymd: string) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6)) / 86_400_000;

/** Every "December 31, 2026", "Dec 02, 2026" or "December 18-20, 2026" in the text, as YYYYMMDD. A day written without
 *  a year is the one nearest the next full date, else the last full date, else the posting: "December 31, 2026 through
 *  January 2" ends in 2027. With none of those it is left out. */
function writtenDates(text: string, posted?: string): string[] {
  const written = [...text.matchAll(MONTH_DAYS)].map(([, month, days, year]) => ({
    year, days: days!.match(/\d+/g)!.map(day => `${String(MONTHS.indexOf(month!.slice(0, 3).toLowerCase()) + 1).padStart(2, '0')}${day.padStart(2, '0')}`),
  }));
  const full = (date: typeof written[number] | undefined) => date && `${date.year}${date.days[0]}`;
  return written.flatMap(({ year, days }, at) => {
    if (year) return days.map(day => year + day);
    const near = full(written.slice(at).find(date => date.year)) ?? full(written.slice(0, at).filter(date => date.year).at(-1)) ?? posted;
    if (!near) return [];
    const away = (ymd: string) => Math.abs(dayNumber(ymd) - dayNumber(near));
    return days.map(day => [-1, 0, 1].map(step => `${+near.slice(0, 4) + step}${day}`).sort((a, b) => away(a) - away(b))[0]!);
  });
}

const ONE_DATE = String.raw`(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,? )?${MONTH} \d{1,2}\b`;
/** "through December 2", "December 1 to December 2" or "December 1-2": the notice says when it ends. "Monday through Friday" does not. */
const END_DATE = new RegExp(String.raw`\b(?:through|thru|until|ending|ends)(?: on)? ${ONE_DATE}`
  + String.raw`|${ONE_DATE}(?:,? \d{4})? ?(?:to|[-–—]) ?${ONE_DATE}`
  + String.raw`|${ONE_DATE}\s*(?:${TO})\s*\d{1,2}\b${NOT_CLOCK}`, 'i');

/**
 * Whether a notice still matters on this day. One that names only days that have all passed is over, and so is one past the
 * end date it gives. One about a lasting change ("effective ...") stays 30 days past its date or its posting. Anything Dale cannot date stays, as NJ Transit still lists it.
 */
export function noticeCurrent(text: string, posted: string | undefined, today: string): boolean {
  if (/until further notice/i.test(text)) return true;
  const dates = writtenDates(text, posted), last = dates.sort().at(-1);
  if (last && (END_DATE.test(text) || !/\b(effective|beginning|begins|starting|starts)\b/i.test(text))) return last >= today;
  const since = [last, posted].filter((date): date is string => !!date).sort().at(-1);
  return !since || addDays(since, EFFECTIVE_DAYS) >= today;
}

const sourceNamed = (data: LatestResponse, name: string, now: number, maxAge: number): LatestSource | undefined => {
  const source = data.sources.find(entry => entry.name === name);
  return source?.receivedAt !== undefined && now - source.receivedAt <= maxAge ? source : undefined;
};

/** NJ Transit's posted bus notices for these lines, one entry per notice, detours first and then newest first as listed. */
export function tripNotices(data: LatestResponse, lines: readonly string[], today: string, now: number): TripNotice[] {
  const notices = new Map<string, TripNotice>();
  for (const { title, description, pubDate, link } of sourceNamed(data, 'njtBusAdvisories', now, NOTICES_MAX_AGE_MS)?.items ?? []) {
    const line = typeof title === 'string' ? /^BUS (\d+)[A-Z]* - /i.exec(title)?.[1] : undefined;
    if (!line || !lines.includes(line) || typeof description !== 'string' || !description.trim()) continue;
    const text = description.replace(/\s+/g, ' ').trim();
    const posted = typeof pubDate === 'string' ? writtenDates(pubDate)[0] : undefined;
    if (!noticeCurrent(text, posted, today)) continue;
    const seen = notices.get(text);
    if (seen) { if (!seen.lines.includes(line)) seen.lines.push(line); continue; }
    const url = typeof link === 'string' ? agencyRssLink(link) : undefined;
    notices.set(text, { text, lines: [line], ...(url && { link: url }), ...(posted && { posted }), detour: /\bdetours?\b/i.test(text) });
  }
  const all = [...notices.values()];
  for (const notice of all) notice.lines.sort((a, b) => Number(a) - Number(b));
  return [...all.filter(n => n.detour), ...all.filter(n => !n.detour)];
}

/** Minutes since midnight for Port Authority's "12:57 PM"; undefined for anything else. */
function clockMinutes(value: LatestItem[string] | undefined): number | undefined {
  const m = typeof value === 'string' ? /^(\d{1,2}):(\d{2})\s*([ap])m$/i.exec(value.trim()) : null;
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) > 59) return;
  return Number(m[1]) % 12 * 60 + Number(m[2]) + (m[3]!.toLowerCase() === 'p' ? 720 : 0);
}

/** Both clocks must be recent: when Dale got the reading, and the time Port Authority wrote on it. */
export function crossingReading(source: LatestSource | undefined, now: number, minuteOfDay: number,
  matches: (entry: LatestItem) => boolean): LatestItem | undefined {
  const current = source?.receivedAt !== undefined && now - source.receivedAt <= TUNNEL_MAX_AGE_MS;
  const item = current ? source.items.find(matches) : undefined;
  const at = clockMinutes(item?.timeStamp);
  if (!item || at === undefined) return;
  const age = (minuteOfDay - at + 1440) % 1440;
  // A clock a few minutes ahead of the phone's is still current.
  if (age > TUNNEL_MAX_AGE_MS / 60_000 && age < 1435) return;
  const minutes = Number(item.routeTravelTime);
  return item.isCrossingClosed === true || (item.isDataAvailable !== false && Number.isFinite(minutes) && minutes > 0) ? item : undefined;
}

/** Port Authority's Lincoln Tunnel reading for the way the rider is going. */
export function tunnelReading(data: LatestResponse, toNewYork: boolean, now: number, minuteOfDay: number): LatestItem | undefined {
  return crossingReading(data.sources.find(source => source.name === 'crossingTimes'), now, minuteOfDay, entry =>
    entry.crossingDisplayName === 'Lincoln Tunnel' && entry.travelDirection === (toNewYork ? 'ToNY' : 'ToNJ'));
}
