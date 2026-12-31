// Dale lives at dale.jeffchristman.com (D147, docs/plans/2026-12-31-own-address.md). A browser keeps saved trips per address, so on its
// first opening there Dale goes to a small page of the old address (public/bring.html), which sends them back after the #, where no server sees them.
import { LIVE_LOCK_KEY, LOCK_KEY, savedLockSessionId } from '../domain/lockStore';

export const NEW = 'https://dale.jeffchristman.com', OLD = 'https://jwchr.github.io', BRING = OLD + '/dale/bring.html';
const MARK = '#dale-move=', STATE = 'dale.move.v1', TRIES = 3;
/** Lists of things with an `id`. What came joins what is here; the rest is taken only where there is nothing. */
const LISTS = ['arriba.favorites.v1.g2', 'arriba.favorites.v1', 'arriba.backups.v1', 'arriba.history.v1'];
const SINGLES = ['arriba.settings.v1', 'arriba.source.v1', 'arriba.printedMoveDone.v1', 'arriba.backupAfter.v1', 'arriba.penn-guide.v1', 'arriba.history.clearedAt.v1',
  'dale.charge.v1', 'dale.charge.guest.v1', 'dale.charge.seen.v1', 'dale.charge.off.v1'];
const MOST = 200_000;

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
/** `number` is the one the old address must send back, so no other page can plant trips here. */
interface Move { done?: true; tries?: number; number?: string }
function readMove(store: Store): Move {
  try { const move: unknown = JSON.parse(store.getItem(STATE) ?? '{}'); return move && typeof move === 'object' ? move : {}; } catch { return {}; }
}
/** Whether the phone kept it. */
function keep(store: Store, name: string, value: string): boolean {
  try { store.setItem(name, value); return store.getItem(name) === value; } catch { return false; }
}
function list(text: string | null): unknown[] {
  try { const value: unknown = JSON.parse(text ?? '[]'); return Array.isArray(value) ? value : []; } catch { return []; }
}
/** Reports saved before #455 have no id: those are the same when all of them is. */
const nameOf = (item: unknown) => { const id = (item as { id?: unknown } | null)?.id; return typeof id === 'string' ? id : JSON.stringify(item); };
function join(name: string, mine: unknown[], came: unknown[]): unknown[] {
  const known = new Set(mine.map(nameOf)), added = came.filter(item => !known.has(nameOf(item)));
  // The history keeps its newest at the end, and what came is older.
  return name === 'arriba.history.v1' ? [...added, ...mine] : [...mine, ...added];
}

/** Saves what the old address sent. 'saved' when all of it is safely here, and only then is the move done; 'full' when the phone
 * did not keep all of it; 'refused' when this is nothing Dale asked for. */
export function takeMoved(hash: string, store: Store): 'saved' | 'full' | 'refused' {
  const move = readMove(store), dot = hash.indexOf('.');
  if (move.done || !move.number || !hash.startsWith(MARK) || hash.slice(MARK.length, dot) !== move.number) return 'refused';
  let sent: Record<string, unknown>;
  try {
    const text = decodeURIComponent(hash.slice(dot + 1)), value: unknown = JSON.parse(text);
    // Twice the most it sends: writing the values as text adds a backslash to every quote.
    if (text.length > 2 * MOST + 2000 || !value || typeof value !== 'object' || Array.isArray(value)) return 'refused';
    sent = value as Record<string, unknown>;
  } catch { return 'refused'; }
  let safe = true;
  for (const name of LISTS) {
    const value = sent[name];
    if (!Object.hasOwn(sent, name) || typeof value !== 'string' || !list(value).length) continue;
    if (!keep(store, name, JSON.stringify(join(name, list(store.getItem(name)), list(value))))) safe = false;
  }
  for (const name of SINGLES) {
    const value = sent[name];
    if (Object.hasOwn(sent, name) && typeof value === 'string' && store.getItem(name) === null && !keep(store, name, value)) safe = false;
  }
  return safe && keep(store, STATE, '{"done":true}') ? 'saved' : 'full';
}

/** Whether a file at the other address answers well. A forward is no answer: with the old forward back on, the two would send a rider round in circles. */
export async function answers(url: string, ms: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try { return (await fetchImpl(url, { cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(ms) })).ok; } catch { return false; }
}

export interface Page {
  origin: string; search: string; hash: string;
  /** Opened from a home screen icon, which belongs to its address. */
  icon: boolean;
  store: Store | undefined;
  /** The old address sends browser tabs on (VITE_OWN_ADDRESS). */
  sendOn: boolean;
  /** Settles once the rider sees the page. Chrome opens some ahead of time and drops them when they leave for another site. */
  shown(): Promise<unknown>;
  answers(url: string, ms: number): Promise<boolean>;
  number(): string;
  clearHash(): void;
  go(url: string): void;
}
/** Before the app starts at the new address. True while the page is on its way to the old one. */
export async function bringTrips(page: Page): Promise<boolean> {
  if (page.origin !== NEW || !page.store) return false;
  const { store } = page;
  if (page.hash.startsWith(MARK)) {
    // What the phone could not keep stays in the address, so the next load of this page tries once more.
    if (takeMoved(page.hash, store) !== 'full') page.clearHash();
    return false;
  }
  const { done, tries = 0 } = readMove(store);
  if (done || tries >= TRIES || page.icon || page.hash) return false;
  await page.shown();
  // Another tab may have brought them in the meantime.
  if (!(await page.answers(BRING, 4000)) || readMove(store).done) return false;
  const number = page.number();
  // Where nothing can be saved, nothing could be brought either, and it would ask for ever.
  if (!keep(store, STATE, JSON.stringify({ tries: tries + 1, number } satisfies Move))) return false;
  page.go(`${BRING}#${number}`);
  return true;
}
/** At the old address, beside the app as it starts: without signal it stays the Dale it was. */
export async function moveOn(page: Page, untouched: () => boolean): Promise<void> {
  if (!page.sendOn || page.origin !== OLD || page.icon || page.hash || (page.search && page.search !== '?go=1')) return;
  await page.shown();
  // A ride in progress stays where its lock and stop alerts are, also one another tab starts while this one waits.
  const riding = () => [LOCK_KEY, LIVE_LOCK_KEY].some(key => savedLockSessionId(page.store, Date.now(), key));
  if (!riding() && await page.answers(`${NEW}/manifest.webmanifest`, 3000) && untouched() && !riding()) page.go(`${NEW}/`);
}

function thisPage(): Page {
  let store: Storage | undefined;
  try { store = localStorage; } catch { /* Blocked: nothing to bring, nothing to keep. */ }
  return {
    origin: location.origin, search: location.search, hash: location.hash, store,
    icon: matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true,
    sendOn: import.meta.env.VITE_OWN_ADDRESS === '1',
    shown: async () => { if ((document as { prerendering?: boolean }).prerendering) await new Promise(seen => document.addEventListener('prerenderingchange', seen, { once: true })); },
    answers, number: () => crypto.randomUUID(),
    clearHash: () => history.replaceState(history.state, '', location.pathname + location.search),
    go: url => location.replace(url),
  };
}
/** Never fails: the whole app waits for it. */
export async function start(): Promise<void> {
  if (location.origin !== NEW && location.origin !== OLD) return;
  try {
    const page = thisPage();
    // Eight seconds for the way there; when it doesn't leave after all, Dale starts here.
    if (await bringTrips(page)) await new Promise(resolve => setTimeout(resolve, 8000));
    let touched = false;
    if (page.sendOn) for (const name of ['pointerdown', 'keydown']) addEventListener(name, () => { touched = true; }, { capture: true, passive: true, once: true });
    void moveOn(page, () => !touched);
  } catch { /* Dale starts without the trips and asks again the next time. */ }
}
