import { parseDataset } from '../domain/dataset';
import { advanceCommuteChanges, officialSchedule, type CommuteChangeState, type ChangedDeparture, type CommuteChange } from '../domain/commuteChanges';
import { loadFavorites, type Favorite } from '../domain/favorites';
import type { Dataset } from '../domain/types';

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && Number.isFinite(new Date(x).getTime());
const texts = (x: unknown): x is string[] => Array.isArray(x) && x.every(text);
const date = (x: unknown) => {
  if (typeof x !== 'string' || !/^\d{8}$/.test(x)) return false;
  const value = new Date(`${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}T12:00:00Z`);
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10).replaceAll('-', '') === x;
};
const departure = (x: unknown): x is ChangedDeparture => record(x) && (x.direction === 'out' || x.direction === 'back') && text(x.route)
  && finite(x.departure) && (x.arrival === undefined || finite(x.arrival)) && typeof x.estimated === 'boolean' && texts(x.stops);
const source = (x: unknown) => record(x) && text(x.source) && text(x.version) && text(x.builtAt);
const notice = (x: unknown): x is CommuteChange => record(x) && ['id', 'favoriteId', 'favoriteKey', 'fromVersion', 'toVersion'].every(k => text(x[k]))
  && ['timetable', 'stops', 'selection', 'uncomparable'].includes(String(x.kind)) && (x.date === undefined || date(x.date))
  && Array.isArray(x.before) && x.before.every(departure) && Array.isArray(x.after) && x.after.every(departure)
  && (x.kind !== 'timetable' || date(x.date))
  && (x.sources === undefined || (record(x.sources) && source(x.sources.before) && source(x.sources.after)));

/** Validate the saved boundary independently of the current network schedule. Never trust arbitrary cached JSON. */
export function parseCommuteChangeState(raw: unknown): CommuteChangeState | undefined {
  try {
    if (!record(raw) || raw.version !== 1 || !texts(raw.favoriteKeys) || !Array.isArray(raw.notices) || !raw.notices.every(notice)) return undefined;
    const baseline = parseDataset(raw.baseline);
    if (!officialSchedule(baseline)) return undefined;
    return { version: 1, baseline, favoriteKeys: raw.favoriteKeys, notices: raw.notices };
  } catch { return undefined; }
}
interface Persistence {
  read(): Promise<unknown>;
  write(state: CommuteChangeState): Promise<void>;
  readDismissals(): Promise<unknown>;
  writeDismissals(ids: string[]): Promise<void>;
}
// Keep recently folded dismissals visible to tabs still showing an older schedule.
const RECENT_DISMISSALS = 256;

export interface SavedCommuteChanges { state: CommuteChangeState; durable: boolean }
/** The baseline and generated notices advance together. Dismissals use a small record under the same lock. */
export function createCommuteChangeStore(persistence: Persistence, exclusive: <T>(job: () => Promise<T>) => Promise<T> = job => job(), currentFavorites?: () => Favorite[] | undefined, initiallyDurable = true) {
  let state: CommuteChangeState | undefined, loaded = false, durable = initiallyDurable;
  // Last dismissals this tab knows of, used when a later read fails so a reloaded baseline cannot bring them back.
  let known = new Set<string>();
  let tail: Promise<unknown> = Promise.resolve();
  const run = (body: () => Promise<SavedCommuteChanges | undefined>) => {
    const job = tail.then(async () => {
      let entered = false;
      try {
        return await exclusive(() => { entered = true; return body(); });
      } catch (error) {
        // Without a cross-tab lock, a whole-state write could lose another tab's
        // update. Keep the in-tab queue and readable baseline, but write nothing.
        if (entered) throw error; // Never replay a body that may already have written.
        durable = false;
        return body();
      }
    });
    tail = job.catch(() => undefined);
    return job;
  };
  async function load(refreshBaseline: boolean): Promise<Set<string>> {
    if (!loaded || (durable && refreshBaseline)) {
      try { state = parseCommuteChangeState(await persistence.read()) ?? state; } catch { durable = false; }
    }
    let dismissed = new Set(known);
    if (durable || !loaded) {
      try {
        const raw = await persistence.readDismissals();
        if (raw !== undefined && !texts(raw)) throw Error('Invalid saved commute dismissals');
        dismissed = known = new Set(raw);
      } catch { durable = false; }
    }
    loaded = true;
    if (state && dismissed.size) state = { ...state, notices: state.notices.filter(n => !dismissed.has(n.id)) };
    return dismissed;
  }

  return {
    advance: (ds: Dataset, favorites: Favorite[], now: number, observeSchedule = true) => run(async () => {
      const dismissed = await load(true);
      // Favorites are shared storage, while React's snapshot belongs to one tab.
      // Read the saved selection inside the same lock before pruning notices.
      if (durable && currentFavorites) {
        let confirmed: Favorite[] | undefined;
        try { confirmed = currentFavorites(); } catch { /* Keep this page session-only. */ }
        if (confirmed) favorites = confirmed;
        else durable = false;
      }
      state = advanceCommuteChanges(state, ds, favorites, now, observeSchedule);
      if (durable) try {
        await persistence.write(state);
        // Trim only after the filtered notices are durable. Older tabs can still see recent dismissals.
        if (dismissed.size > RECENT_DISMISSALS) await persistence.writeDismissals([...dismissed].slice(-RECENT_DISMISSALS));
      } catch { durable = false; }
      return { state, durable };
    }),
    dismiss: (id: string) => run(async () => {
      const dismissed = await load(false);
      if (!state) return undefined;
      if (state.notices.some(n => n.id === id)) {
        state = { ...state, notices: state.notices.filter(n => n.id !== id) };
        known.add(id);
        if (durable) try {
          dismissed.add(id);
          await persistence.writeDismissals([...dismissed]);
        } catch { durable = false; }
      }
      return { state, durable };
    }),
  };
}

const stores = new Map<string, ReturnType<typeof createCommuteChangeStore>>();
export function commuteChangeStore(api: string, favoriteStorage: Pick<Storage, 'getItem'> | undefined) {
  let store = stores.get(api);
  if (!store) {
    const readFavorites = () => {
      if (!favoriteStorage) return undefined;
      const raw = favoriteStorage.getItem('arriba.favorites.v1');
      const entries: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(entries)) return undefined;
      const favorites = loadFavorites({ getItem: () => raw });
      // A permissive display loader dropping damaged records is not deletion authority.
      return favorites.length === entries.length ? favorites : undefined;
    };
    // Check during render, before the existing favorites-saving effect can
    // normalize damaged startup data to an apparently intentional empty list.
    let initiallyDurable = false;
    try { initiallyDurable = readFavorites() !== undefined; } catch { /* Session-only. */ }
    // This is only a Cache API key. It is never fetched, sent to the Worker or shared with another service.
    const key = api + '/v1/local-commute-changes';
    const dismissalKey = key + '/dismissed';
    const read = async (entry: string) => (await (await caches.open('dale-commute-changes-v1')).match(entry))?.json();
    const write = async (entry: string, value: unknown) => {
      await (await caches.open('dale-commute-changes-v1')).put(entry, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));
    };
    store = createCommuteChangeStore({
      read: () => read(key), write: state => write(key, state),
      readDismissals: () => read(dismissalKey), writeDismissals: ids => write(dismissalKey, ids),
    }, job => navigator.locks ? navigator.locks.request(key, job) : Promise.reject(Error('Cross-tab locking unavailable')), readFavorites, initiallyDurable);
    stores.set(api, store);
  }
  return store;
}
