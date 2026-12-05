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
  | { state: 'held'; gapStart: number; gapEnd: number; reason: 'save_gap' | 'unreadable_alert' }
  | { state: 'clear' };

type TimedMessage = { alert: NwsAlertProperties; effective: number; issuanceTime: number };
type WarningInterval = { id: string; event: string; start: number; end: number; unreadable?: true };

function parseTimestamp(value: string | null): number | undefined {
  const timestamp = value === null ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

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
    const effective = parseTimestamp(alert.effective);
    // Without effective, the message cannot be ordered within its issuance.
    if (effective === undefined) continue;
    byId.set(alert.id, { alert, effective, issuanceTime: parseTimestamp(alert.sent) ?? effective });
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

function* warningIntervals(messages: readonly NwsAlertProperties[]): Generator<WarningInterval> {
  for (const chain of warningChains(messages)) {
    const placesByMessage = new Map(chain.map(({ alert }) => [alert.id, alert.geocode.UGC]));
    const referencesByMessage = new Map(chain.map(({ alert }) => [alert.id, alert.references]));
    const issuances = new Map<number, TimedMessage[]>();
    chain.sort((a, b) =>
      a.issuanceTime - b.issuanceTime || a.effective - b.effective || a.alert.id.localeCompare(b.alert.id),
    );
    for (const message of chain) {
      const issuance = issuances.get(message.issuanceTime);
      if (issuance) issuance.push(message);
      else issuances.set(message.issuanceTime, [message]);
    }

    const active = new Map<string, WarningInterval>();
    function* closePlace(place: string, effective: number): Generator<WarningInterval> {
      const interval = active.get(place);
      if (!interval) return;
      active.delete(place);
      const end = Math.min(interval.end, effective);
      if (interval.start < end) yield { ...interval, end };
    }

    for (const issuance of issuances.values()) {
      const listedPlaces = new Set<string>();
      // NWS often lists every earlier message in references, not just the newest. Only the newest
      // referenced messages (those no other referenced message points back past) say which places
      // this issuance replaces, so an older Alert cannot end a sibling branch that is still active.
      const referencedIds = new Set(issuance.flatMap(({ alert }) => alert.references.map((ref) => ref.identifier)));
      const supersededIds = new Set([...referencedIds].flatMap((id) => (referencesByMessage.get(id) ?? []).map((ref) => ref.identifier)));
      const referencedPlaces = new Set(
        [...referencedIds].filter((id) => !supersededIds.has(id)).flatMap((id) => placesByMessage.get(id) ?? []),
      );
      let earliestEffective = Infinity;
      for (const { alert, effective } of issuance) {
        earliestEffective = Math.min(earliestEffective, effective);

        const ugc = alert.geocode.UGC;
        const isCancel = alert.messageType === 'Cancel';
        if (isCancel && ugc.length === 0) {
          for (const place of active.keys()) yield* closePlace(place, effective);
          continue;
        }
        const qualifies = !isCancel && stormEvents.has(alert.event);
        const start = Math.max(effective, parseTimestamp(alert.onset) ?? effective);
        const end = parseTimestamp(alert.ends) ?? parseTimestamp(alert.expires) ?? Infinity;
        for (const place of new Set(ugc)) {
          if (!stormPlaces.has(place)) continue;
          listedPlaces.add(place);
          yield* closePlace(place, effective);
          if (qualifies && start < end) {
            active.set(place, {
              id: alert.id, event: alert.event, start, end,
              unreadable: end === Infinity ? true : undefined,
            });
          }
        }
      }

      // An omitted place is dropped only when this issuance names a message covering it.
      for (const place of referencedPlaces) {
        if (!listedPlaces.has(place)) yield* closePlace(place, earliestEffective);
      }
    }
    yield* active.values();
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
  const warnings = new Map<string, Set<string>>();
  let unreadableStart = Infinity;
  for (const interval of warningIntervals(messages)) {
    if (interval.start >= end || interval.end <= start) continue;
    if (interval.unreadable) {
      unreadableStart = Math.min(unreadableStart, interval.start);
      continue;
    }
    const ids = warnings.get(interval.event);
    if (ids) ids.add(interval.id);
    else warnings.set(interval.event, new Set([interval.id]));
  }
  if (warnings.size) return { state: 'left_out', warnings: [...warnings].map(([event, ids]) => ({ event, ids: [...ids] })) };
  if (resolved) return resolved.decision === 'counted' ? { state: 'clear' } : { state: 'left_out', warnings: [] };
  if (unreadableStart < end) {
    return { state: 'held', gapStart: Math.max(unreadableStart, start), gapEnd: end, reason: 'unreadable_alert' };
  }

  const saves = alertSaveTimesMs.filter((time) => time > start && time < end).sort((a, b) => a - b);
  let previous = start;
  for (const time of [...saves, end]) {
    if (time - previous > HOUR_MS) return { state: 'held', gapStart: previous, gapEnd: time, reason: 'save_gap' };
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
    if (!interval.unreadable && interval.start <= nowMs && interval.start < end && interval.end > start) return true;
  }
  return false;
}
