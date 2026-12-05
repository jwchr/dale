import { parseYmd, zonedWallTime } from './time';

// NWS forecast zones and county UGCs, confirmed Dec 5, 2026 from https://api.weather.gov/zones.
export const STORM_FORECAST_ZONES = [
  'NJZ002', 'NJZ004', // West and East Passaic
  'NJZ006', // Hudson
  'NJZ103', 'NJZ104', // West and East Bergen
  'NJZ105', 'NJZ106', // West and East Essex
  'NYZ072', // Manhattan
] as const;
export const STORM_COUNTY_UGCS = [
  'NJC003', 'NJC013', 'NJC017', 'NJC031', 'NYC061', // Bergen, Essex, Hudson, Passaic, Manhattan
] as const;

const stormPlaces = new Set<string>([...STORM_FORECAST_ZONES, ...STORM_COUNTY_UGCS]);
const stormEvents = new Set([
  'Winter Storm Warning', 'Blizzard Warning', 'Ice Storm Warning',
  'Flood Warning', 'Flash Flood Warning', 'Coastal Flood Warning',
]);
const HOUR_MS = 3_600_000;

// Checked by hand Dec 4, 2026 in the Iowa State University NWS warning archive
// (mesonet.agron.iastate.edu/vtec), office OKX: no qualifying warning for these places.
export const PRE_ARCHIVE_CLEAR: ReadonlySet<string> = new Set([
  '20261108', '20261109', '20261110', '20261111', '20261112', '20261113',
  '20261114', '20261115', '20261116', '20261117', '20261118', '20261119',
  '20261120', '20261121', '20261122', '20261123', '20261124', '20261125',
]);

export interface NwsAlertProperties {
  id: string;
  status: string;
  messageType: 'Alert' | 'Update' | 'Cancel';
  event: string;
  sent: string;
  effective: string;
  onset: string | null;
  ends: string | null;
  expires: string;
  geocode: { UGC: readonly string[] };
  references: readonly { identifier: string; sent: string }[];
}

export type WeatherVerdict =
  | { state: 'left_out'; warnings: { event: string; ids: string[] }[] }
  | { state: 'held'; gapStart: number; gapEnd: number }
  | { state: 'clear' };

type TimedMessage = { alert: NwsAlertProperties; effective: number; sent: number };
const messageOrder = { Alert: 0, Update: 1, Cancel: 2 };

function warningChains(messages: readonly NwsAlertProperties[]): TimedMessage[][] {
  const byId = new Map<string, TimedMessage>();
  const parents = new Map<string, string>();
  function root(id: string): string {
    let parent = parents.get(id);
    while (parent !== undefined) {
      const grandparent = parents.get(parent);
      if (grandparent !== undefined) parents.set(id, grandparent);
      id = parent;
      parent = grandparent;
    }
    return id;
  }

  for (const alert of messages) {
    if (alert.status !== 'Actual' || byId.has(alert.id)) continue;
    const effective = Date.parse(alert.effective);
    if (!Number.isFinite(effective)) continue;
    byId.set(alert.id, { alert, effective, sent: Date.parse(alert.sent) });
    for (const { identifier } of alert.references) {
      // An earlier message can be missing from this batch while still linking its successors.
      const ancestor = root(identifier);
      const member = root(alert.id);
      if (ancestor !== member) parents.set(member, ancestor);
    }
  }

  const chains = new Map<string, TimedMessage[]>();
  for (const message of byId.values()) {
    const id = root(message.alert.id);
    const chain = chains.get(id);
    if (chain) chain.push(message);
    else chains.set(id, [message]);
  }
  return [...chains.values()];
}

function* warningIntervals(messages: readonly NwsAlertProperties[]) {
  for (const chain of warningChains(messages)) {
    chain.sort((a, b) =>
      a.effective - b.effective || a.sent - b.sent ||
      messageOrder[a.alert.messageType] - messageOrder[b.alert.messageType] ||
      a.alert.id.localeCompare(b.alert.id),
    );
    for (const [index, { alert, effective }] of chain.entries()) {
      if (alert.messageType === 'Cancel') break;
      if (!stormEvents.has(alert.event) || !alert.geocode.UGC.some((place) => stormPlaces.has(place))) continue;
      const start = Math.max(effective, alert.onset === null ? effective : Date.parse(alert.onset));
      const end = Math.min(Date.parse(alert.ends ?? alert.expires), chain[index + 1]?.effective ?? Infinity);
      if (start < end) yield { id: alert.id, event: alert.event, start, end };
    }
  }
}

function weatherWindow(serviceDate: string): [start: number, end: number] {
  const [y, m, d] = parseYmd(serviceDate);
  return [
    zonedWallTime(y, m, d, 5, 0, 'America/New_York'),
    zonedWallTime(y, m, d, 22, 0, 'America/New_York'),
  ];
}

export function weatherVerdict(
  serviceDate: string,
  messages: readonly NwsAlertProperties[],
  alertSaveTimesMs: readonly number[],
  resolved?: { decision: 'left_out' | 'counted' },
): WeatherVerdict {
  if (PRE_ARCHIVE_CLEAR.has(serviceDate)) return { state: 'clear' };
  const [start, end] = weatherWindow(serviceDate);
  const warnings = new Map<string, string[]>();
  for (const interval of warningIntervals(messages)) {
    if (interval.start >= end || interval.end <= start) continue;
    const ids = warnings.get(interval.event);
    if (ids) ids.push(interval.id);
    else warnings.set(interval.event, [interval.id]);
  }
  if (warnings.size) return { state: 'left_out', warnings: [...warnings].map(([event, ids]) => ({ event, ids })) };
  if (resolved) return resolved.decision === 'counted' ? { state: 'clear' } : { state: 'left_out', warnings: [] };

  const saves = alertSaveTimesMs.filter((time) => time > start && time < end).sort((a, b) => a - b);
  let previous = start;
  for (const time of [...saves, end]) {
    if (time - previous > HOUR_MS) return { state: 'held', gapStart: previous, gapEnd: time };
    previous = time;
  }
  return { state: 'clear' };
}

/** Whether a qualifying warning has overlapped today's window by now, with a fresh alert save. */
export function warningActiveToday(
  serviceDate: string,
  messages: readonly NwsAlertProperties[],
  nowMs: number,
  lastSaveMs: number | null,
): boolean {
  if (lastSaveMs === null || !Number.isFinite(lastSaveMs) || nowMs - lastSaveMs > HOUR_MS) return false;
  const [start, end] = weatherWindow(serviceDate);
  if (nowMs < start) return false;
  for (const interval of warningIntervals(messages)) {
    if (interval.start <= nowMs && interval.start < end && interval.end > start) return true;
  }
  return false;
}
