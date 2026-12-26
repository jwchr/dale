// How full a bus or train is, only as NJ Transit reports it (roadmap E3, D102). Nothing here is estimated.

/** One reading for a whole vehicle. */
export const LOADS = ['empty', 'many', 'few', 'full'] as const;
export type Load = typeof LOADS[number];
/** Anything else, a missing value included, is no reading; it never makes the rest of an answer unusable. */
export const readLoad = (value: unknown): Load | undefined => LOADS.find((load) => load === value);

/** GTFS-Realtime OccupancyStatus numbers NJ Transit sends for trains. 7 is "no data", and the rest were never seen. */
const GTFS_LOADS: Readonly<Record<number, Load>> = { 0: 'empty', 1: 'many', 2: 'few', 5: 'full' };
export const trainLoad = (status: number | null | undefined): Load | undefined => typeof status === 'number' ? GTFS_LOADS[status] : undefined;
/** NJ Transit marks 95 to 98% of its buses "few seats" at every hour of the day (saved answers of Dec 22, 2026), so
 * for a bus that is a default and not a reading. Only "full" says something. */
export const busLoad = (status: number | null | undefined): 'full' | undefined => trainLoad(status) === 'full' ? 'full' : undefined;
/** The same reading in NJ Transit's second bus feed (HALF_EMPTY, FULL or N/A). */
export const secondFeedLoad = (value: unknown): 'full' | undefined => value === 'FULL' ? 'full' : undefined;

/** NJ Transit's passenger count for one train on a station board: percent full, when it was counted, and each car. */
export interface TrainCount { percent: number; at: number; /** Percent per car, front to back. */ cars?: number[] }
/** A count this old no longer describes the train. Nine in ten were newer than this when NJ Transit sent them. */
export const TRAIN_COUNT_MS = 15 * 60_000;
export const MAX_CARS = 14;
/** Standing riders take a count past 100; NJ Transit's own went to 125. Far above that is not a count. */
export const isPercentFull = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 250;

/** Read a count from Dale's Worker. A bad one is dropped, and bad cars leave the count for the whole train. */
export function readTrainCount(value: unknown, receivedAt: number): TrainCount | undefined {
  if (!value || typeof value !== 'object') return;
  const { percent, at, cars } = value as Record<string, unknown>;
  if (!isPercentFull(percent) || !Number.isSafeInteger(at) || (at as number) <= 0 || (at as number) > receivedAt) return;
  const byCar = Array.isArray(cars) && cars.length > 1 && cars.length <= MAX_CARS && cars.every(isPercentFull) ? cars as number[] : undefined;
  return { percent, at: at as number, ...(byCar && { cars: byCar }) };
}
/** The count while it still says something about the train. */
export const currentCount = (count: TrainCount | undefined, now: number) => count && now - count.at <= TRAIN_COUNT_MS ? count : undefined;
/** NJ Transit's own colors change at 34 and at 67 percent. */
export const countLevel = (percent: number): 'low' | 'mid' | 'high' => percent < 34 ? 'low' : percent < 67 ? 'mid' : 'high';
