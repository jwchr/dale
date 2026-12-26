import { railLines } from '../src/domain/railLines';
import { trainLineTotal, trainWeekStart, type TrainLineStats, type TrainStats } from '../src/domain/stats';
import { addTrainDays, type TrainDayRow } from '../src/domain/trainLateness';
import type { HistoryStorage } from './history-journal';
import { readTrainLateness, recentTrainLatenessDates, type SavedTrainDay } from './train-lateness';

function totals(days: SavedTrainDay[], rows: TrainDayRow[]) {
  const lines: TrainLineStats[] = [];
  for (const { code: line } of railLines()) {
    const lineRows = rows.filter(row => row.line === line);
    const { measured, notMeasured, cutShort, canceled, knownDays, allDays, onTimeShare, median, nineInTen } = addTrainDays(lineRows);
    const total = { line, measured, notMeasured, cutShort, canceled, knownDays, allDays, onTimeShare, median, nineInTen };
    if (trainLineTotal(total) === 0) continue;
    lines.push(knownDays === 0 && lineRows.some(row => row.knowledge === 'not-known') ? { ...total, zeroOnly: true } : total);
  }
  return { lines, unknownLine: days.reduce((sum, day) => sum + day.unknownLine, 0) };
}

export class TrainStatsStore {
  private cached?: { key: string; value: TrainStats | undefined };

  constructor(private storage: HistoryStorage) {}

  read(): TrainStats | undefined {
    const dates = recentTrainLatenessDates(this.storage), through = dates[0];
    if (!through) return;
    const from = trainWeekStart(through);
    // Include the dates between the two ends so an in-window backfill refreshes this result too.
    const key = dates.filter(date => date >= from).join(',');
    if (this.cached?.key === key) return this.cached.value;
    const { days, rows } = readTrainLateness(this.storage, from, through);
    const latest = days.at(-1);
    if (!latest) return;
    const end = through.replaceAll('-', '');
    const yesterday = { date: through, partial: !latest.completeness.complete,
      ...totals([latest], rows.filter(row => row.date === end)) };
    const week = { from, through, countedDays: days.length, partial: days.filter(day => !day.completeness.complete).length,
      ...totals(days, rows) };
    const value = week.lines.length || week.unknownLine ? { yesterday, week } : undefined;
    this.cached = { key, value };
    return value;
  }
}
