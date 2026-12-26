import { FILLER_DELAY } from './liveTrains';
import { railLineByCode, railLineById, railLines } from './railLines';
import { STATS_ZONE } from './stats';
import { serviceTimeToInstant, validServiceDate } from './time';

const HOUR = 3600, MAX_GAP = 600;
const OVER = 122, ON_TIME_LAST = 6;
const LINE_CODES = railLines().map(line => line.code);

/** Feed and stop instants are Unix seconds, as in GTFS-RT. Dale's savedAt is Unix milliseconds. */
export interface TrainStop {
  stopId: string;
  scheduledTime?: number;
  /** A departure schedule can order stops but cannot be used to calculate arrival delay. */
  departureScheduledTime?: number;
  time?: number;
  delay?: number;
  skipped: boolean;
}
export interface TrainUpdate {
  trainNumber: string;
  startDate?: string;
  route?: string;
  canceled: boolean;
  stops: readonly TrainStop[];
}
export interface TrainUpdateFeed {
  header: { timestamp: number };
  savedAt: number;
  trains: readonly TrainUpdate[];
}

interface Terminal {
  stopId: string;
  /** Its own scheduled time, kept if a later answer leaves it out; null if it never had one. */
  scheduledTime: number | null;
  /** The other stops of the answer that last listed this one. */
  others: string[];
  status: 'ahead' | 'reached' | 'cut-short';
  delay: number | null;
}
interface TrainRecord {
  line: string | null;
  canceled: boolean;
  hadDelay: boolean;
  hadNonzeroDelay: boolean;
  terminal: Terminal | null;
}
export interface TrainLatenessState {
  date: string;
  lastFeedAt: number | null;
  coveredSeconds: number;
  missingStartDates: number;
  /** Whether the last accepted answer still listed an unfinished train from this service date. */
  running: boolean;
  trains: Record<string, TrainRecord>;
}

export function trainLatenessWindow(date: string) {
  const at = (hour: number) => serviceTimeToInstant(date, hour * HOUR, STATS_ZONE, 'wall');
  return { start: at(4), end: at(28), cutoff: at(30) };
}

export function createTrainLatenessState(date: string): TrainLatenessState {
  if (!validServiceDate(date)) throw new Error('Expected a train service date in YYYYMMDD format');
  return { date, lastFeedAt: null, coveredSeconds: 0, missingStartDates: 0, running: false, trains: {} };
}

/** Raw files and packs both begin with their 13-digit save time after the last slash. */
export function sortTrainUpdateFiles(names: readonly string[]): string[] {
  const basename = (name: string) => name.slice(name.lastIndexOf('/') + 1);
  return [...names].sort((a, b) => {
    const first = basename(a), second = basename(b);
    return first < second ? -1 : first > second ? 1 : 0;
  });
}

function stopDelay({ delay, time, scheduledTime }: TrainStop) {
  const late = delay ?? (time !== undefined && scheduledTime !== undefined ? time - scheduledTime : undefined);
  return late === FILLER_DELAY ? undefined : late;
}

function updateTrain(previous: TrainRecord | undefined, update: TrainUpdate, timestamp: number): TrainRecord {
  let terminal = previous?.terminal ?? null;
  let hadDelay = previous?.hadDelay ?? false, hadNonzeroDelay = previous?.hadNonzeroDelay ?? false;
  const line = railLineById(update.route ?? '')?.code ?? previous?.line ?? null;
  if (!update.canceled) {
    // The last stop is the last one listed. A few answers list stops out of order, so a stop scheduled earlier than one
    // before it is passed over. A stop with no schedule belongs with the stop listed before it.
    let last: TrainStop | undefined, latest = -Infinity, inOrder = true;
    for (const stop of update.stops) {
      const delay = stopDelay(stop);
      hadDelay ||= delay !== undefined;
      hadNonzeroDelay ||= delay !== undefined && delay !== 0;
      const at = stop.scheduledTime ?? stop.departureScheduledTime;
      if (at !== undefined) inOrder = at >= latest;
      if (!inOrder) continue;
      last = stop;
      latest = at ?? latest;
    }
    // An answer out of order can pass over the known last stop while still listing it. A stop known to come before it
    // never takes its place, unless this answer schedules it later.
    const planned = terminal && update.stops.find(stop => stop.stopId === terminal!.stopId);
    if (last && planned && terminal!.others.includes(last.stopId)) {
      const from = planned.scheduledTime ?? planned.departureScheduledTime, to = last.scheduledTime ?? last.departureScheduledTime;
      if (from === undefined || to === undefined || to <= from) last = planned;
    }
    if (last) {
      const { stopId } = last;
      const own = last.scheduledTime ?? last.departureScheduledTime;
      const scheduledTime = own ?? (terminal?.stopId === stopId ? terminal.scheduledTime : null);
      const gone = terminal && !update.stops.some(stop => stop.stopId === terminal!.stopId) ? terminal : null;
      // Only a new stop shown to be scheduled at the same time or later corrects the list.
      const corrected = gone !== null && !gone.others.includes(stopId)
        && own !== undefined && gone.scheduledTime !== null && own >= gone.scheduledTime;
      if (gone?.status === 'reached') terminal = gone; // a finished train stays finished
      else if (gone && !corrected) terminal = { ...gone, status: 'cut-short', delay: null };
      else {
        const status = last.skipped ? 'cut-short' : last.time !== undefined && last.time <= timestamp ? 'reached' : 'ahead';
        terminal = { stopId, scheduledTime, others: update.stops.map(stop => stop.stopId).filter(id => id !== stopId),
          status, delay: status === 'reached' ? stopDelay(last) ?? null : null };
      }
    }
  }
  return { line, canceled: update.canceled, hadDelay, hadNonzeroDelay, terminal };
}

// Count time between readings only where their gap inside the service window is at most ten minutes.
function coveredGap(from: number, to: number, start: number, end: number) {
  const seconds = Math.min(to, end) - Math.max(from, start);
  return seconds > 0 && seconds <= MAX_GAP ? seconds : 0;
}

export function foldTrainUpdates(state: TrainLatenessState, feed: TrainUpdateFeed): TrainLatenessState {
  const { start, end, cutoff } = trainLatenessWindow(state.date);
  const { timestamp } = feed.header;
  if (!epochSeconds(timestamp) || timestamp <= (state.lastFeedAt ?? 0) || timestamp > cutoff / 1000
    || !Number.isSafeInteger(feed.savedAt) || feed.savedAt < start || feed.savedAt > cutoff
    || (feed.savedAt > end && !state.running)) return state;

  const trains = Object.assign(Object.create(null) as TrainLatenessState['trains'], state.trains);
  let missingStartDates = state.missingStartDates, running = false;
  for (const update of feed.trains) {
    if (!validServiceDate(update.startDate)) {
      missingStartDates++;
      continue;
    }
    if (update.startDate !== state.date || !update.trainNumber) continue;
    const train = updateTrain(trains[update.trainNumber], update, timestamp);
    trains[update.trainNumber] = train;
    running ||= !train.canceled && train.terminal?.status !== 'reached';
  }
  const coveredSeconds = state.coveredSeconds + coveredGap(state.lastFeedAt ?? start / 1000, timestamp, start / 1000, end / 1000);
  return { date: state.date, lastFeedAt: timestamp, coveredSeconds, missingStartDates, running, trains };
}

const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const count = (value: unknown): value is number => integer(value) && value >= 0;
const epochSeconds = (value: unknown): value is number => integer(value) && value > 0 && value <= 8.64e12;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function validTrain(value: unknown): value is TrainRecord {
  if (!record(value)) return false;
  const { line, canceled, hadDelay, hadNonzeroDelay, terminal } = value;
  if ((line !== null && (typeof line !== 'string' || !railLineByCode(line))) || typeof canceled !== 'boolean'
    || typeof hadDelay !== 'boolean' || typeof hadNonzeroDelay !== 'boolean' || (hadNonzeroDelay && !hadDelay)) return false;
  return terminal === null || (record(terminal) && typeof terminal.stopId === 'string' && terminal.stopId.length > 0
    && (terminal.scheduledTime === null || epochSeconds(terminal.scheduledTime))
    && Array.isArray(terminal.others) && terminal.others.every(id => typeof id === 'string') && (terminal.status === 'reached' || terminal.status === 'ahead' || terminal.status === 'cut-short')
    && (terminal.delay === null || (terminal.status === 'reached' && integer(terminal.delay) && hadDelay
      && (terminal.delay === 0 || hadNonzeroDelay))));
}

/** Validate a decoded JSON checkpoint before using it to resume counting. */
export function parseTrainLatenessState(value: unknown): TrainLatenessState | undefined {
  if (!record(value)) return;
  const { date, lastFeedAt, coveredSeconds, missingStartDates, running, trains } = value;
  if (!validServiceDate(date) || (lastFeedAt !== null && !epochSeconds(lastFeedAt)) || !count(coveredSeconds)
    || !count(missingStartDates) || typeof running !== 'boolean' || !record(trains)) return;
  const { start, end, cutoff } = trainLatenessWindow(date);
  const entries = Object.entries(trains);
  if (!entries.every(([id, train]) => id.length > 0 && validTrain(train))) return;
  if (lastFeedAt === null) {
    if (coveredSeconds || missingStartDates || running || entries.length) return;
  } else if (lastFeedAt > cutoff / 1000
    || coveredSeconds > Math.max(0, Math.min(lastFeedAt, end / 1000) - start / 1000)) return;
  return { date, lastFeedAt, coveredSeconds, missingStartDates, running, trains: trains as Record<string, TrainRecord> };
}

type Knowledge = 'known' | 'not-known' | 'no-delay';
interface TrainCounts { measured: number; notMeasured: number; cutShort: number; canceled: number }
export interface TrainDayRow extends TrainCounts {
  date: string;
  line: string;
  knowledge: Knowledge;
  /** Early, then minute 0 through 120, then 121 minutes or more. */
  histogram: number[];
}
const zeroCounts = (): TrainCounts => ({ measured: 0, notMeasured: 0, cutShort: 0, canceled: 0 });
const emptyHistogram = () => new Array<number>(OVER + 1).fill(0);
const delayBin = (seconds: number) => Math.max(0, Math.min(OVER, Math.floor(seconds / 60) + 1));

export function finishTrainDay(state: TrainLatenessState) {
  const byLine = new Map<string, TrainDayRow>();
  for (const line of LINE_CODES) {
    byLine.set(line, { date: state.date, line, ...zeroCounts(), knowledge: 'no-delay', histogram: emptyHistogram() });
  }
  let unknownLine = 0;
  for (const train of Object.values(state.trains)) {
    const row = train.line === null ? undefined : byLine.get(train.line);
    if (!row) {
      unknownLine++;
      continue;
    }
    if (train.canceled) {
      row.canceled++;
      continue;
    }
    if (train.hadNonzeroDelay) row.knowledge = 'known';
    else if (train.hadDelay && row.knowledge === 'no-delay') row.knowledge = 'not-known';

    const terminal = train.terminal;
    if (terminal?.status === 'cut-short') row.cutShort++;
    else if (terminal?.status === 'reached' && terminal.delay !== null) {
      const bin = delayBin(terminal.delay);
      row.histogram[bin] = row.histogram[bin]! + 1;
      row.measured++;
    } else row.notMeasured++;
  }
  const rows = [...byLine.values()];
  for (const row of rows) {
    if (row.knowledge !== 'not-known') continue;
    row.notMeasured += row.measured;
    row.measured = 0;
    row.histogram.fill(0);
  }
  const { start, end } = trainLatenessWindow(state.date);
  const hours = (end - start) / (1000 * HOUR);
  const tail = coveredGap(state.lastFeedAt ?? start / 1000, end / 1000, start / 1000, end / 1000);
  const coveredHours = (state.coveredSeconds + tail) / HOUR;
  const completeness = { complete: coveredHours === hours && state.missingStartDates === 0,
    hours, coveredHours, missingStartDates: state.missingStartDates };
  return { rows, completeness, unknownLine };
}

function percentile(histogram: number[], measured: number, fraction: number): number | 'early' | 'over' | null {
  if (!measured) return null;
  let rank = Math.ceil(measured * fraction);
  for (const [bin, count] of histogram.entries()) {
    rank -= count;
    if (rank <= 0) {
      if (bin === 0) return 'early';
      if (bin === OVER) return 'over';
      return bin - 1;
    }
  }
  return null;
}

/** Adds the daily rows for one line, leaving missing or open-ended percentile values explicit. */
export function addTrainDays(rows: readonly TrainDayRow[]) {
  const counts = zeroCounts(), histogram = emptyHistogram();
  let knownDays = 0;
  for (const row of rows) {
    counts.measured += row.measured;
    counts.notMeasured += row.notMeasured;
    counts.cutShort += row.cutShort;
    counts.canceled += row.canceled;
    if (row.knowledge !== 'known') continue;
    knownDays++;
    for (const [bin, n] of row.histogram.entries()) histogram[bin] = histogram[bin]! + n;
  }
  const measured = histogram.reduce((sum, n) => sum + n, 0);
  const onTime = histogram.slice(0, ON_TIME_LAST + 1).reduce((sum, n) => sum + n, 0);
  const median = percentile(histogram, measured, 0.5), p90 = percentile(histogram, measured, 0.9);
  return { ...counts, histogram, knownDays, allDays: rows.length, onTimeShare: measured ? onTime / measured : null,
    median, nineInTen: typeof p90 === 'number' ? p90 + 1 : p90 };
}
