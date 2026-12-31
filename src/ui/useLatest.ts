import { useCallback, useEffect, useState } from 'react';
import { LATEST_GROUPS, LATEST_PATH, type LatestResponse } from '../domain/latestReadings';

const TIMEOUT_MS = 10_000;

export type LatestRead = 'reading' | 'ok' | 'failed';

function isLatestResponse(answer: unknown): answer is LatestResponse {
  const data = answer as LatestResponse | null;
  return data?.v === 1 && Number.isFinite(data.at) && Array.isArray(data.sources)
    && data.sources.every(source => source && typeof source.name === 'string' && typeof source.agency === 'string'
      && LATEST_GROUPS.includes(source.group) && Array.isArray(source.items)
      && (source.omitted === undefined || (Number.isInteger(source.omitted) && source.omitted >= 0))
      && source.items.every(item => item && !Array.isArray(item) && typeof item === 'object'
        && Object.values(item).every(value => ['string', 'boolean', 'number'].includes(typeof value))));
}

/** The newest saved reading of every agency feed. */
export const useLatest = (api: string | undefined, refreshMs: number, options?: PollOptions) => usePolled(api && api + LATEST_PATH, isLatestResponse, refreshMs, options);

interface PollOptions { keepLast?: boolean; page?: string }
/**
 * One of the server's answers, read again on this interval while the app is on screen.
 * `undefined` until the first answer, `null` when the last read failed. With `keepLast`, one failed read keeps the
 * answer already on screen; whoever shows it checks each reading's own age. A new `page` reads again at once.
 * The last value says how the newest read is going, for a button that asks again.
 * `good` must be the same function at every render.
 */
export function usePolled<T>(url: string | undefined, good: (answer: unknown) => answer is T, refreshMs: number, { keepLast = false, page }: PollOptions = {}): [T | null | undefined, () => void, LatestRead] {
  const [data, setData] = useState<T | null>();
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<LatestRead>('reading');
  useEffect(() => {
    if (!url) return;
    let refresh: ReturnType<typeof setInterval> | undefined;
    let active: AbortController | undefined;
    const failed = () => { setData(last => keepLast && last ? last : null); setRead('failed'); };
    async function load() {
      if (active || document.visibilityState === 'hidden') return;
      const controller = new AbortController();
      active = controller;
      setRead('reading');
      const deadline = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(url!, { signal: controller.signal });
        const next: unknown = response.ok ? await response.json() : null;
        if (active === controller) { if (good(next)) { setData(next); setRead('ok'); } else failed(); }
      } catch {
        if (active === controller) failed();
      } finally {
        clearTimeout(deadline);
        if (active === controller) active = undefined;
      }
    }
    const stop = () => {
      clearInterval(refresh);
      active?.abort();
      active = undefined;
    };
    const onVisibility = () => {
      stop();
      if (document.visibilityState === 'hidden') return;
      void load();
      refresh = setInterval(load, refreshMs);
    };
    document.addEventListener('visibilitychange', onVisibility);
    onVisibility();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      stop();
    };
  }, [url, good, attempt, refreshMs, keepLast, page]);
  return [data, useCallback(() => setAttempt(prev => prev + 1), []), read];
}
