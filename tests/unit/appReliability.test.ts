import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { useLiveDepartures } from '../../src/ui/useLiveDepartures';
import { Stats } from '../../src/ui/Stats';
import { DataUsage } from '../../src/ui/DataUsage';
import { CommuteChanges } from '../../src/ui/CommuteChanges';
import { strings } from '../../src/ui/i18n';
import { departureEvidence, type DepartureRequest } from '../../src/domain/liveDepartures';
import type { CommuteChange } from '../../src/domain/commuteChanges';
import { liveDataset, NOW } from '../helpers/liveBus';

const hooks = vi.hoisted(() => ({
  index: 0,
  slots: [] as unknown[],
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
}));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useId: () => 'test-id',
  useRef: (initial: unknown) => {
    const i = hooks.index++;
    return hooks.slots[i] ??= { current: initial };
  },
  useState: (initial: unknown) => {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = initial;
    return [hooks.slots[i], (next: unknown) => {
      hooks.slots[i] = typeof next === 'function' ? next(hooks.slots[i]) : next;
    }];
  },
  useEffect: (effect: () => (() => void) | undefined, deps: unknown[]) => {
    const i = hooks.index++;
    const prev = hooks.slots[i] as unknown[] | undefined;
    if (prev && deps.every((dep, j) => Object.is(dep, prev[j]))) return;
    hooks.slots[i] = deps;
    hooks.effects.push(() => {
      hooks.cleanups.get(i)?.();
      hooks.cleanups.delete(i);
      const cleanup = effect();
      if (cleanup) hooks.cleanups.set(i, cleanup);
    });
  },
}));

function render<T>(component: () => T) {
  hooks.index = 0;
  const view = component();
  for (const effect of hooks.effects.splice(0)) effect();
  return view;
}

function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return text(node.props.children);
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

class Visibility extends EventTarget {
  visibilityState = 'visible';
  change(state: string) {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

const api = 'https://dale.example.test';
let doc: Visibility;
beforeEach(() => {
  hooks.slots = [];
  doc = new Visibility();
  vi.stubGlobal('document', doc);
  vi.useFakeTimers();
});
afterEach(() => {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const completed = () => vi.advanceTimersByTimeAsync(0);

it('keeps only overlapping exact departures on an expanded board and uses the original evidence age', async () => {
  const first: DepartureRequest = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
  const second = { ...first, serviceDate: '20261105' };
  const next = { ...first, serviceDate: '20261106' };
  const feed = { state: 'ok', timestamp: NOW };
  const batchFor = (queries: DepartureRequest[]) => ({
    v: 1, source: 'NJ Transit GTFS-RT G2', feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, vehicles: feed, updates: feed,
    items: queries.map(query => ({
      query, updatedAt: NOW,
      departure: { stopIndex: query.stopIndex, at: NOW + 240_000, observedAt: NOW, kind: 'departure' },
    })),
  });
  let finish: (r: Response) => void = () => {};
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(batchFor([first, second])))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetch);

  const board = (requests: DepartureRequest[], now = NOW, endpoint = api, ds = liveDataset) =>
    render(() => useLiveDepartures(ds, requests, endpoint, now));
  board([first, second]);
  await completed();
  expect(board([first, second])?.state).toBe('available');
  const pending = board([second, next]);
  expect(pending?.state).toBe('available');
  expect(pending?.batch?.items.map(it => it.query)).toEqual([second]);
  expect(pending?.batch?.receivedAt).toBe(NOW);
  expect(departureEvidence(pending?.batch, pending?.batch?.items[0], NOW)).toMatchObject({
    kind: 'live', boarding: { at: NOW + 240_000, observedAt: NOW },
  });
  const aged = board([second, next], NOW + 180_000)?.batch;
  expect(departureEvidence(aged, aged?.items[0], NOW + 180_000).kind).toBe('stale');
  finish(Response.json(batchFor([second, next])));
  board([second, next]);
  await completed();
  expect(board([second, next])?.batch?.items.map(it => it.query)).toEqual([second, next]);

  expect(board([first])?.state).toBe('checking');
  const abandoned = fetch.mock.calls.at(-1)?.[1].signal as AbortSignal;
  expect(board([second], NOW, api, structuredClone(liveDataset))?.batch).toBeUndefined();
  expect(abandoned.aborted).toBe(true);
  expect(board([second], NOW, api + '/other')?.batch).toBeUndefined();
});

it('keeps live arrivals and asks again at once when the app is hidden and shown before the aborted request ends', async () => {
  const query: DepartureRequest = { tripId: 'T1', serviceDate: '20261104', stopIndex: 1, toStopIndex: 2 };
  const feed = { state: 'ok', timestamp: NOW };
  const batch = {
    v: 1, source: 'NJ Transit GTFS-RT G2', feedVersion: liveDataset.meta.feedVersion, receivedAt: NOW, vehicles: feed, updates: feed,
    items: [{ query, updatedAt: NOW, departure: { stopIndex: 1, at: NOW + 240_000, observedAt: NOW, kind: 'departure' } }],
  };
  const abortable = (_url: URL, init: RequestInit) => new Promise<Response>((_, reject) =>
    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(batch)).mockImplementation(abortable);
  vi.stubGlobal('fetch', fetch);
  const board = () => render(() => useLiveDepartures(liveDataset, [query], api, NOW));
  board();
  await completed();
  expect(board()?.state).toBe('available');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  doc.change('hidden');
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(3);
  await completed();
  expect(board()?.state).toBe('available');
});

it('stops Stats while hidden, aborts an in-flight request and refreshes immediately each time it returns', async () => {
  let lateAnswer: (response: Response) => void = () => {};
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { lateAnswer = resolve; }))
    .mockResolvedValueOnce(new Response('', { status: 500 }))
    .mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetch);
  const stats = () => render(() => Stats({ api, lang: 'en', now: NOW }));
  stats();
  expect(fetch).toHaveBeenCalledTimes(1);
  doc.change('hidden');
  expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(125_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(2);
  await completed();
  lateAnswer(new Response('', { status: 404 }));
  await completed();
  expect(text(stats())).toContain(strings.en.stats.unavailable);
  doc.change('hidden');
  doc.change('visible');
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each(['/v1/status', '/v1/collection'])('ends Loading when %s stalls and offers a bilingual retry', async stalled => {
  let stalls = true;
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const isStatus = url.endsWith('/v1/status');
    const status = { vehicles: { state: 'ok' }, updates: { state: 'ok' } };
    const collection = { collection: { startedAt: NOW - 86_400_000, archive: { reservedBytes: 0 }, rawArchive: { hoursUTC: [{ hour: '2026-11-04T12', feeds: {} }] } } };
    if (url.endsWith(stalled) && stalls) return Promise.resolve({
      ok: true,
      json: () => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))),
    } as Response);
    return Promise.resolve(Response.json(isStatus ? status : collection));
  });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', fetch);
  const usage = () => render(() => DataUsage({ api, lang: 'es', tz: 'America/New_York' }));
  expect(text(usage())).toContain('Cargando…');
  await vi.advanceTimersByTimeAsync(11_999);
  expect(text(usage())).toContain('Cargando…');
  await vi.advanceTimersByTimeAsync(1);
  const failed = usage();
  expect(text(failed)).not.toContain('Cargando…');
  if (stalled.endsWith('status')) expect(text(failed)).toContain('No se pudo revisar');
  else expect(text(failed)).toContain('No se pudo leer el estado.');
  const retry = elements(failed).find(el => el.type === 'button');
  expect(text(retry)).toBe(strings.es.retry);
  stalls = false;
  (retry?.props.onClick as () => void)();
  usage();
  await completed();
  expect(text(usage())).toContain('Cada fuente');
  expect(elements(usage()).some(el => el.type === 'button')).toBe(false);
});

it('re-enables a failed dismiss, shows the storage warning and allows retrying it', async () => {
  const notice: CommuteChange = {
    id: 'notice', favoriteId: 'favorite', favoriteKey: 'favorite-key', kind: 'selection',
    fromVersion: 'old', toVersion: 'new', before: [], after: [],
  };
  const dismiss = vi.fn().mockRejectedValueOnce(new Error('synthetic storage failure')).mockResolvedValueOnce(undefined);
  const props = {
    notices: [notice], favorites: [], durable: true, dismiss, t: strings.en, lang: 'en' as const,
    tz: 'America/New_York', ds: liveDataset, now: NOW, reversedIds: new Set<string>(),
    onTimetable: vi.fn(), onReselect: vi.fn(),
  };
  const card = () => render(() => CommuteChanges(props));
  const control = (view: ReactNode) => elements(view).find(el => el.type === 'button')!;
  const button = { disabled: false, closest: () => undefined, isConnected: true, focus: vi.fn() };
  (elements(card())[0]?.props.ref as { current: unknown }).current = { querySelectorAll: () => [button] };
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const click = (view: ReactNode) =>
    (control(view).props.onClick as (event: unknown) => Promise<void>)({ currentTarget: button });
  const job = click(card());
  expect(control(card()).props.disabled ?? button.disabled).toBe(true);
  await expect(job).resolves.toBeUndefined();
  const restored = card();
  expect(control(restored).props.disabled ?? button.disabled).toBe(false);
  expect(text(restored)).toContain(strings.en.commuteChanges.storage);
  await click(restored);
  expect(dismiss.mock.calls).toEqual([['notice'], ['notice']]);
});
