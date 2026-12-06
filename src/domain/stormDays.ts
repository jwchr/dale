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

type TimedMessage = { alert: NwsAlertProperties; effective: number; issuanceTime: number; sent: number | undefined };
// issued is when the message that opened the warning was issued (-Infinity if unreadable). endedAtUnknownTime marks a warning that a
// message with no readable time may have replaced or cancelled (see warningIntervals).
type WarningInterval = {
  id: string; event: string; start: number; end: number; issued: number; unreadable?: true; endedAtUnknownTime?: true;
};
// At the same issue and start time, a Cancel is applied after an Update, and within one issuance a message is
// applied after the messages it references, so the result never depends on message ids.
const messageOrder: Record<string, number> = { Alert: 0, Update: 1, Cancel: 2 };

// NWS times always carry a zone. One without Z or an offset would be read in the computer's own
// zone, so the same record could give different answers on different machines; treat it as unreadable.
const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseTimestamp(value: string | null): number | undefined {
  const timestamp = value === null || !zoned.test(value.trim()) ? NaN : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

const hasReadableTime = (alert: NwsAlertProperties): boolean =>
  (parseTimestamp(alert.effective) ?? parseTimestamp(alert.sent)) !== undefined;

// One Actual message per id: the first copy with a readable time, else the first copy. The timeline and the
// checks on unreadable messages both read this list, so an unreadable copy of a placed message neither holds
// the day nor makes its ends unsure (CodeRabbit CLI at 6227bda).
function preferredCopies(messages: readonly NwsAlertProperties[]): NwsAlertProperties[] {
  const byId = new Map<string, NwsAlertProperties>();
  for (const alert of messages) {
    if (alert.status !== 'Actual') continue;
    const kept = byId.get(alert.id);
    if (kept && (hasReadableTime(kept) || !hasReadableTime(alert))) continue;
    byId.set(alert.id, alert);
  }
  return [...byId.values()];
}

function warningChains(messages: readonly NwsAlertProperties[]): {
  chains: TimedMessage[][];
  referencesById: Map<string, string[]>;
} {
  const byId = new Map<string, TimedMessage>();
  // The ids each message names, untimed ones included, so lineage runs through a message that cannot be
  // placed in time (CodeRabbit CLI at a3e2b51). Messages arrive one per id (see preferredCopies).
  const referencesById = new Map<string, string[]>();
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
    const sent = parseTimestamp(alert.sent);
    const effective = parseTimestamp(alert.effective) ?? sent;
    // Without effective or sent, the message cannot be placed in time, so it stays off the timeline
    // (weatherVerdict holds the day instead), but it still links the messages it names to its successors.
    referencesById.set(alert.id, alert.references.map(({ identifier }) => identifier));
    if (effective !== undefined) byId.set(alert.id, { alert, effective, issuanceTime: sent ?? effective, sent });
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
  return { chains: [...chains.values()], referencesById };
}

// Puts each message after every message of the same issuance that it references, keeping the sorted order
// otherwise. If references loop, the first remaining message in sorted order goes next.
function referenceOrder(members: TimedMessage[]): TimedMessage[] {
  if (members.length < 2) return members;
  const ids = new Set(members.map(({ alert }) => alert.id));
  const placed = new Set<string>();
  const remaining = [...members];
  const ordered: TimedMessage[] = [];
  while (remaining.length) {
    const ready = remaining.findIndex(({ alert }) => alert.references.every(({ identifier }) =>
      identifier === alert.id || !ids.has(identifier) || placed.has(identifier)));
    const [next] = remaining.splice(Math.max(ready, 0), 1) as [TimedMessage];
    placed.add(next.alert.id);
    ordered.push(next);
  }
  return ordered;
}

// Reads messages already reduced to one Actual copy per id (see preferredCopies).
function* warningIntervals(messages: readonly NwsAlertProperties[]): Generator<WarningInterval> {
  // Messages with neither a readable sent nor effective time are left out of the chains, so when they replaced
  // or cancelled the messages they name is unknown (CodeRabbit CLI at 9d34609).
  const untimedEnders = messages.filter((alert) => alert.references.length > 0 && !hasReadableTime(alert));
  const { chains, referencesById } = warningChains(messages);
  for (const chain of chains) {
    const issuances = new Map<number, TimedMessage[]>();
    chain.sort((a, b) =>
      a.issuanceTime - b.issuanceTime ||
      a.effective - b.effective ||
      (messageOrder[a.alert.messageType] ?? 1) - (messageOrder[b.alert.messageType] ?? 1) ||
      a.alert.id.localeCompare(b.alert.id),
    );
    for (const message of chain) {
      const issuance = issuances.get(message.issuanceTime);
      if (issuance) issuance.push(message);
      else issuances.set(message.issuanceTime, [message]);
    }
    for (const [time, members] of issuances) issuances.set(time, referenceOrder(members));

    // Every live warning for each place, by message id. Usually one; two Alerts or Updates of one issuance
    // that do not replace each other both stay live, so a later Cancel or Update can still end either.
    const active = new Map<string, Map<string, WarningInterval>>();
    // Every id each message descends from (itself included), so a Cancel can end the live
    // descendants of the message it names. Read from the whole batch, so a child that sorts
    // before its parent (same time or clock skew) still inherits the parent's ancestors.
    const lineage = new Map<string, Set<string>>();
    function ancestorsOf(id: string): Set<string> {
      const known = lineage.get(id);
      if (known) return known;
      // Walk the whole graph for each id and cache only the finished set, so a reference loop
      // can never leave a partial ancestry behind for another message to reuse.
      const ancestors = new Set([id]);
      const queue = [id];
      for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
        for (const parent of referencesById.get(next) ?? []) {
          if (!ancestors.has(parent)) { ancestors.add(parent); queue.push(parent); }
        }
      }
      lineage.set(id, ancestors);
      return ancestors;
    }
    function descendsFrom(id: string, references: Set<string>): boolean {
      for (const ancestor of ancestorsOf(id)) if (references.has(ancestor)) return true;
      return false;
    }
    // A references list can carry the whole history. A named message that another named message descends
    // from adds nothing, so only the latest message named on each branch says what an Update replaces; a
    // shared original then reaches a sibling branch only when it is the latest named (CodeRabbit CLI at 1d2ea75).
    // Named messages that reach each other (a reference loop) are all kept (CodeRabbit CLI at a3e2b51).
    function latestOf(references: Set<string>): Set<string> {
      const latest = new Set([...references].filter((ref) => ![...references].some((other) =>
        other !== ref && ancestorsOf(other).has(ref) && !ancestorsOf(ref).has(other))));
      return latest.size > 0 ? latest : references;
    }
    // Marks a warning an untimed message may have ended: one naming it or any message it descends from. A Cancel
    // that lists places ends only those; an Update or Alert may end it anywhere, by leaving a place out or
    // downgrading it (Neon ze, CodeRabbit CLI at df4232b).
    function finish(place: string, interval: WarningInterval): WarningInterval {
      const lineage = ancestorsOf(interval.id);
      const unknownEnd = untimedEnders.some((ender) => {
        if (ender.messageType === 'Cancel' && ender.geocode.UGC.length > 0 && !ender.geocode.UGC.includes(place)) return false;
        if (lineage.has(ender.id)) return false;
        // An Update, like a timed one, replaces only the latest message it names on each branch (CodeRabbit CLI at efd0104).
        const named = new Set(ender.references.map(({ identifier }) => identifier));
        return [...(ender.messageType === 'Cancel' ? named : latestOf(named))].some((identifier) => lineage.has(identifier));
      });
      return unknownEnd ? { ...interval, endedAtUnknownTime: true } : interval;
    }
    // Each place an issuance's Alerts and Updates list, with the ids of the messages that list it. A Cancel
    // lists only what it ends, so it never keeps a place listed and never drops a place by leaving it out.
    let listers = new Map<string, Set<string>>();
    // Each message an issuance's Alerts and Updates replace, with the earliest effective time of the messages
    // that replace it.
    let replacedAt = new Map<string, number>();
    // The same, with each replacing message's own id and time, so a place it leaves out can end at an earlier
    // Cancel of it.
    let replacedBy = new Map<string, { id: string; effective: number }[]>();
    // Whether one Alert or Update of the current issuance replaces another (set per issuance).
    let replaces: (from: string, to: string) => boolean = () => false;
    // The ids of the current issuance's Alerts and Updates.
    let replacingIds: string[] = [];
    // When a place whose warning came from this message is left out by the issuance, the time it ends then.
    // Only a message that replaces this one keeps the place listed for it; a parallel sibling that lists
    // the place keeps its own warning, not this one.
    // A message that relists the place after another one between them left it out does not keep it either: the
    // warning ends at the drop and the relist opens its own (CodeRabbit CLI at 6227bda).
    function omittedAt(place: string, id: string): number {
      const listed = listers.get(place) ?? new Set<string>();
      const droppedBefore = (lister: string) => replacingIds.some((between) =>
        !listed.has(between) && replaces(lister, between) && replaces(between, id));
      const stillListed = [...listed].some((lister) => !replacedAt.has(lister) && replaces(lister, id) && !droppedBefore(lister));
      if (stillListed) return Infinity;
      // An Update a readable Cancel already named came before that Cancel, so the place ended by then
      // (CodeRabbit CLI at 5808019).
      return Math.min(...(replacedBy.get(id) ?? []).map((by) => Math.min(by.effective, cancelledBefore(by.id, place))));
    }
    // Ended warnings, kept until the whole chain is read, since a later Cancel can still move their ends earlier.
    const done: { place: string; interval: WarningInterval }[] = [];
    function closeWarning(place: string, interval: WarningInterval, effective: number): void {
      const live = active.get(place);
      if (!live?.delete(interval.id)) return;
      if (live.size === 0) active.delete(place);
      // An earlier Update of the same issuance that left the place out ends it first.
      const end = Math.min(interval.end, effective, omittedAt(place, interval.id));
      // Whatever ends this warning (a Cancel, a downgrade or an Update that leaves the place out) also ends, from
      // its own time, the earlier warnings this one replaced. An Update that took effect later ended them at its own
      // later time, so without this they would run past the end, even when it came before their onset (CodeRabbit
      // CLI at 1d2ea75 and ef093cb).
      // A parallel Update that replaced the same warning and is still in force keeps it running (Neon zg).
      // When the issuance that ends it also left the place out earlier, the earlier warnings end then too
      // (CodeRabbit CLI at f372fcb).
      const cut = Math.min(effective, omittedAt(place, interval.id));
      const lineage = ancestorsOf(interval.id);
      const stillReplacing = [...live.values()].map(({ id }) => ancestorsOf(id));
      for (const earlier of done) {
        if (earlier.place === place && lineage.has(earlier.interval.id) &&
          !stillReplacing.some((ancestors) => ancestors.has(earlier.interval.id))) {
          earlier.interval.end = Math.min(earlier.interval.end, cut);
        }
      }
      done.push({ place, interval: { ...interval, end } });
    }
    // A Cancel that names messages also ends, from its own time, the already-ended warnings those messages
    // replaced: a warning an advisory Update ended at 7 AM stops at a 4:30 AM Cancel of that advisory. A live
    // warning on the place that still descends from one keeps it running (CodeRabbit CLI at efd0104).
    function cancelEnded(cancelId: string, references: Set<string>, effective: number, place: string | null): void {
      const named = new Set([...references].flatMap((id) => [...ancestorsOf(id)]));
      for (const earlier of done) {
        if (place !== null && earlier.place !== place) continue;
        if (!named.has(earlier.interval.id) || ancestorsOf(earlier.interval.id).has(cancelId)) continue;
        const live = [...(active.get(earlier.place)?.values() ?? [])];
        if (live.some(({ id }) => ancestorsOf(id).has(earlier.interval.id))) continue;
        earlier.interval.end = Math.min(earlier.interval.end, effective);
      }
    }
    // Each message a Cancel already read names, with that Cancel's time and places. A warning whose sent time is
    // unreadable can sort after a readable Cancel of it; it still ends there (CodeRabbit CLI at 6227bda).
    const earlierCancels = new Map<string, { time: number; places: readonly string[] }[]>();
    function cancelledBefore(id: string, place: string): number {
      const cancels = (earlierCancels.get(id) ?? []).filter(({ places }) => places.length === 0 || places.includes(place));
      return Math.min(...cancels.map(({ time }) => time));
    }
    function liveWarnings(): [string, WarningInterval][] {
      return [...active].flatMap(([place, live]) => [...live.values()].map((interval): [string, WarningInterval] => [place, interval]));
    }

    for (const issuance of issuances.values()) {
      const issuanceIds = new Set(issuance.map(({ alert }) => alert.id));
      listers = new Map();
      replacedAt = new Map();
      replacedBy = new Map();
      const replacing = issuance.filter(({ alert }) => alert.messageType !== 'Cancel');
      // A message never replaces itself, and two Alerts or Updates of one issuance that name each other (a
      // reference loop) do not replace each other: neither one's places end because the other left them out.
      const issuanceRefs = new Map(replacing.map(({ alert }) => [alert.id, alert.references.map((ref) => ref.identifier)]));
      const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
        if (from === to) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return (issuanceRefs.get(from) ?? []).some((next) => reaches(next, to, seen));
      };
      replaces = (from, to) => from !== to && reaches(from, to) && !reaches(to, from);
      replacingIds = replacing.map(({ alert }) => alert.id);
      // Read the whole issuance first, so a Cancel applied after an Update still sees what that Update left out.
      for (const { alert, effective } of replacing) {
        // Only a replacing message's time ends a place it leaves out; a sibling Cancel's time does not,
        // and neither does the time of a message that does not replace that place's warning.
        for (const { identifier } of alert.references) {
          if (reaches(identifier, alert.id)) continue;
          replacedAt.set(identifier, Math.min(replacedAt.get(identifier) ?? Infinity, effective));
          replacedBy.set(identifier, [...(replacedBy.get(identifier) ?? []), { id: alert.id, effective }]);
        }
        // Only a message that opens a warning keeps a place listed; a downgrade (for example to an
        // Advisory) or an already-ended warning lists nothing.
        const start = Math.max(effective, parseTimestamp(alert.onset) ?? effective);
        const end = parseTimestamp(alert.ends) ?? parseTimestamp(alert.expires) ?? Infinity;
        if (!stormEvents.has(alert.event) || start >= end) continue;
        for (const place of alert.geocode.UGC) {
          if (!stormPlaces.has(place)) continue;
          const ids = listers.get(place);
          if (ids) ids.add(alert.id);
          else listers.set(place, new Set([alert.id]));
        }
      }
      for (const { alert, effective, sent } of issuance) {
        const ugc = alert.geocode.UGC;
        const isCancel = alert.messageType === 'Cancel';
        const references = new Set(alert.references.map((ref) => ref.identifier));
        const replacedBranches = latestOf(references);
        if (isCancel) {
          for (const id of references) {
            const cancels = earlierCancels.get(id) ?? [];
            cancels.push({ time: effective, places: ugc });
            earlierCancels.set(id, cancels);
          }
        }
        if (isCancel && ugc.length === 0) {
          // A Cancel with no places ends the live warnings that descend from the messages it names
          // (none, if that branch already ended). Only a Cancel naming nothing ends the whole chain.
          for (const [place, interval] of liveWarnings()) {
            if (references.size === 0 || descendsFrom(interval.id, references)) closeWarning(place, interval, effective);
          }
          if (references.size > 0) cancelEnded(alert.id, references, effective, null);
          continue;
        }
        const qualifies = !isCancel && stormEvents.has(alert.event);
        const start = Math.max(effective, parseTimestamp(alert.onset) ?? effective);
        const end = parseTimestamp(alert.ends) ?? parseTimestamp(alert.expires) ?? Infinity;
        for (const place of new Set(ugc)) {
          if (!stormPlaces.has(place)) continue;
          for (const interval of [...(active.get(place)?.values() ?? [])]) {
            // A Cancel that names messages ends a listed place's warning only when it comes from one of them,
            // so a Cancel for an old branch cannot end a sibling branch that took the place over.
            if (isCancel && references.size > 0 && !descendsFrom(interval.id, references)) continue;
            if (!isCancel && interval.id !== alert.id && (issuanceIds.has(interval.id)
              // Two Alerts or Updates of one issuance are parallel unless one replaces the other (a reference
              // loop replaces neither way): the later one in sort order does not cut the earlier one short.
              ? !replaces(alert.id, interval.id)
              // A later one ends a warning only when it replaces it or names a message it descends from, so a
              // parallel branch it does not name keeps its own warning (CodeRabbit CLI at df4232b).
              : references.size > 0 && !ancestorsOf(alert.id).has(interval.id) &&
                !descendsFrom(interval.id, replacedBranches))) continue;
            // An Update a readable Cancel already named came before that Cancel, which ended the warnings it
            // replaced at its own time (CodeRabbit CLI at 5808019).
            closeWarning(place, interval, Math.min(effective, cancelledBefore(alert.id, place)));
          }
          if (isCancel && references.size > 0) cancelEnded(alert.id, references, effective, place);
          const until = Math.min(end, cancelledBefore(alert.id, place));
          if (qualifies && start < until) {
            const live = active.get(place) ?? new Map<string, WarningInterval>();
            live.set(alert.id, {
              // An unreadable sent time proves nothing about when it was issued (CodeRabbit CLI at f372fcb).
              id: alert.id, event: alert.event, start, end: until, issued: sent ?? -Infinity,
              unreadable: end === Infinity ? true : undefined,
            });
            active.set(place, live);
          }
        }
      }

      // A place an Update leaves out ends only when its active warning came from a message that
      // Update replaces. A sibling branch (even one issued a second earlier) or an older message
      // listed in a full-history references list never ends a warning another message replaced and relisted.
      // A listing by a message that another message in this issuance replaces does not keep the place.
      for (const [place, interval] of liveWarnings()) {
        const omitted = omittedAt(place, interval.id);
        if (omitted !== Infinity) closeWarning(place, interval, omitted);
      }
    }
    for (const [place, interval] of liveWarnings()) done.push({ place, interval });
    for (const { place, interval } of done) if (interval.start < interval.end) yield finish(place, interval);
  }
}

function untimedWarning(alert: NwsAlertProperties): boolean {
  return alert.status === 'Actual' && alert.messageType !== 'Cancel' && stormEvents.has(alert.event) &&
    alert.geocode.UGC.some((place) => stormPlaces.has(place)) &&
    parseTimestamp(alert.sent) === undefined && parseTimestamp(alert.effective) === undefined;
}

// Readable Cancels that name this warning end each place they list (a Cancel listing no places ends them all),
// even when the warning's own sent and effective times are unreadable. The warning ends once every one of
// its places has (CodeRabbit CLI at a3e2b51).
function cancelledAt(alert: NwsAlertProperties, messages: readonly NwsAlertProperties[]): number {
  const ours = alert.geocode.UGC.filter((place) => stormPlaces.has(place));
  const endedAt = new Map<string, number>();
  for (const cancel of messages) {
    if (cancel.status !== 'Actual' || cancel.messageType !== 'Cancel') continue;
    if (!cancel.references.some(({ identifier }) => identifier === alert.id)) continue;
    const time = parseTimestamp(cancel.effective) ?? parseTimestamp(cancel.sent);
    if (time === undefined) continue;
    // Like the main loop, only a Cancel with no places is global; one naming places ends only those.
    const listed = cancel.geocode.UGC;
    for (const place of ours) {
      if (listed.length > 0 && !listed.includes(place)) continue;
      endedAt.set(place, Math.min(endedAt.get(place) ?? Infinity, time));
    }
  }
  return ours.length === 0 ? Infinity : Math.max(...ours.map((place) => endedAt.get(place) ?? Infinity));
}

// Whether a warning surely overlapped a window that opens at start: its times are readable, and no message with
// an unknown time may have ended it first. A warning that took effect when issued, inside the window, surely
// touched it; one already on before the window, or issued for a later onset, may have ended before either.
function surelyRan(interval: WarningInterval, start: number): boolean {
  if (interval.unreadable) return false;
  return !interval.endedAtUnknownTime || (interval.start >= start && interval.start <= interval.issued);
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
  messages = preferredCopies(messages);
  const [start, end] = weatherWindow(serviceDate);
  const warnings = new Map<string, Set<string>>();
  let unreadableStart = Infinity;
  for (const interval of warningIntervals(messages)) {
    if (interval.start >= end || interval.end <= start) continue;
    // A warning that may not have touched the window holds the day instead of leaving it out.
    if (!surelyRan(interval, start)) {
      unreadableStart = Math.min(unreadableStart, interval.start);
      continue;
    }
    const ids = warnings.get(interval.event);
    if (ids) ids.add(interval.id);
    else warnings.set(interval.event, new Set([interval.id]));
  }
  // A real warning for our places with neither a readable sent nor effective time cannot be placed in
  // time, so it may have touched this day: hold the day instead of calling it clear.
  // A readable end before the window, or a readable onset after it, rules the day out, as it would
  // for a timed warning.
  // A readable onset at or after a readable end means the warning never ran, so it holds nothing.
  // A readable Cancel naming the warning counts as its end (see cancelledAt).
  if (messages.some((alert) => {
    if (!untimedWarning(alert)) return false;
    const until = Math.min(parseTimestamp(alert.ends) ?? parseTimestamp(alert.expires) ?? Infinity,
      cancelledAt(alert, messages));
    const from = parseTimestamp(alert.onset) ?? -Infinity;
    return from < until && until > start && from < end;
  })) unreadableStart = -Infinity;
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
  if (lastSaveMs === null || !Number.isFinite(lastSaveMs)) return false;
  const saveAge = nowMs - lastSaveMs;
  // A save from the future, or a now that is not a number, is not a fresh save.
  if (!(saveAge >= 0 && saveAge <= HOUR_MS)) return false;

  const [start, end] = weatherWindow(serviceDate);
  if (nowMs < start) return false;
  for (const interval of warningIntervals(preferredCopies(messages))) {
    if (surelyRan(interval, start) && interval.start <= nowMs && interval.start < end && interval.end > start) return true;
  }
  return false;
}
