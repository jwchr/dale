import { checkedEstimates, sumEstimateCounts, usualEstimateMinutes, type EstimateCounts } from '../src/domain/estimateDay';
import { NJT_HORIZONS } from '../src/domain/etaBacktest';
import { ESTIMATE_DAYS, ESTIMATE_LEAD, YESTERDAY_ROUTES, type EstimateLine, type EstimateStats, type YesterdayRouteId } from '../src/domain/stats';
import { readEstimateScores, usableEstimateDays, type SavedEstimateScore } from './estimate-score';
import type { RawHeldStorage } from './raw-held';
import { DAY_MS, utcDate } from './transit-trouble-reducer';

const LEAD = NJT_HORIZONS.findIndex(lead => lead === ESTIMATE_LEAD);

function line(days: readonly SavedEstimateScore[], route: string): EstimateLine | null {
  const sum = sumEstimateCounts(days.flatMap(({ routes }): EstimateCounts[] => { const one = routes[route]?.[LEAD]; return one ? [one] : []; }));
  const checked = checkedEstimates(sum);
  return checked ? { checked, within3: sum.within3, usual: usualEstimateMinutes(sum) ?? null } : null;
}

/** NJ Transit's estimates for the rider's lines, as totals only: no trip, bus or stop. */
export class EstimateStatsStore {
  private cached?: { key: string; value: EstimateStats | undefined };
  constructor(private readonly storage: RawHeldStorage) {}

  read(): EstimateStats | undefined {
    const [date, ...older] = usableEstimateDays(this.storage, ESTIMATE_DAYS);
    if (!date) return;
    const oldest = utcDate(Date.parse(date + 'T00:00:00Z') - (ESTIMATE_DAYS - 1) * DAY_MS);
    const wanted = [date, ...older.filter(day => day >= oldest)], key = wanted.join();
    if (this.cached?.key === key) return this.cached.value;
    const days = readEstimateScores(this.storage, wanted.length), newest = days.slice(-1);
    const routes = Object.fromEntries(YESTERDAY_ROUTES.map(route => [route, { day: line(newest, route), recent: line(days, route) }]));
    const value: EstimateStats = { date, from: wanted.at(-1)!, days: days.length, routes: routes as Record<YesterdayRouteId, EstimateStats['routes'][YesterdayRouteId]> };
    this.cached = { key, value };
    return value;
  }
}
