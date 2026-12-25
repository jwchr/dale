// Keeps an open Dale current without interrupting anyone.
// - After a deploy the browser installs the new offline worker, which then waits for every old page to close.
//   A phone's home-screen app can stay open for weeks, so at a safe moment this page tells the waiting worker
//   to take over (`dale-activate`, public/sw.js) and reloads only if the page itself is from an older build.
// - `reloadWhenSafe()` asks for a plain reload at the next safe moment (the schedule on the server changed).
// A safe moment: the app was just opened, came back after being hidden for a minute, or sat untouched for a
// minute, and no page of this site holds updates (`holdUpdates()`: a bus is being followed).
const HOLD = 'dale-update-hold';
export const AWAY_MS = 60_000;
export const CHECK_EVERY_MS = 10 * 60_000;
const TICK_MS = 30_000;
/** An untouched page still counts as just opened this long: a saved schedule's check and download end within it. */
const JUST_OPENED_MS = 20_000;
const PAGE_TIMEOUT_MS = 8_000;

let holds = 0;
let reloadWanted = false;
let settle: ((forSchedule?: boolean) => void) | undefined;

/** Nothing reloads or swaps workers until the returned function is called. Other tabs honor it too. */
export function holdUpdates(): () => void {
  holds++;
  let free: (() => void) | undefined;
  let released = false;
  try {
    void navigator.locks?.request(HOLD, { mode: 'shared' }, () => new Promise<void>((resolve) => {
      if (released) resolve(); else free = resolve;
    })).catch(() => { /* this page's own count still holds */ });
  } catch { /* no Web Locks: this page's own count still holds */ }
  return () => {
    if (released) return;
    released = true;
    holds--;
    free?.();
  };
}

/** Reload at the next safe moment. */
export function reloadWhenSafe(): void {
  reloadWanted = true;
  settle?.(true);
}

export interface UpdateEnv {
  now(): number;
  visible(): boolean;
  /** A worker controls this page (false on the very first visit). */
  controlled(): boolean;
  /** No page of this site holds updates. */
  free(): Promise<boolean>;
  /** The page now served names a different app script than this page runs. */
  pageChanged(): Promise<boolean>;
  reload(): void;
  on(type: 'visibility' | 'input' | 'controller', fn: () => void): void;
  every(ms: number, fn: () => void): void;
}

/** The app script a page names: Vite's hashed entry file. */
export function entryScript(html: string): string | undefined {
  return html.match(/<script[^>]*\bsrc="([^"]*assets\/[^"]+\.js)"/)?.[1]?.split('/').pop();
}

const browserEnv = (): UpdateEnv => ({
  now: () => Date.now(),
  visible: () => document.visibilityState === 'visible',
  controlled: () => !!navigator.serviceWorker?.controller,
  free: async () => {
    if (holds > 0) return false;
    if (!navigator.locks) return true;
    try { return await navigator.locks.request(HOLD, { ifAvailable: true }, async (lock) => lock !== null); } catch { return true; }
  },
  pageChanged: async () => {
    const own = entryScript(document.documentElement.outerHTML);
    // A page that cannot be compared is reloaded: the new worker has the whole new app saved, so that is safe.
    if (!own) return true;
    try {
      const res = await fetch(import.meta.env.BASE_URL, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
      return !res.ok || entryScript(await res.text()) !== own;
    } catch { return true; }
  },
  reload: () => location.reload(),
  on: (type, fn) => {
    if (type === 'visibility') document.addEventListener('visibilitychange', fn);
    else if (type === 'controller') navigator.serviceWorker?.addEventListener('controllerchange', fn);
    else for (const name of ['pointerdown', 'keydown']) addEventListener(name, fn, { capture: true, passive: true });
  },
  every: (ms, fn) => { setInterval(fn, ms); },
});

/** `reg` is the offline worker's registration; without one (no support, or it failed) only `reloadWhenSafe` acts. */
export function watchForUpdates(reg?: { readonly waiting: { postMessage(message: unknown): void } | null; update(): Promise<unknown> }, env: UpdateEnv = browserEnv()): void {
  let hadController = env.controlled();
  const openedAt = env.now();
  let lastInput = openedAt, inputs = 0, hiddenAt: number | undefined, checkedAt = env.now();
  let stale = false, asked = false, busy = false, again = false, reloaded = false;
  const run = async () => {
    if (reloaded) return;
    if (busy) { again = true; return; }
    busy = true;
    try {
      if (!(await env.free())) return;
      if (stale) {
        const touched = inputs;
        const changed = await env.pageChanged();
        // The comparison can take seconds. A rider who touched the app or began following a bus meanwhile
        // is no longer at a safe moment, whatever it found: stay stale and try again at the next one (#481).
        if (inputs !== touched || !(await env.free())) return;
        if (changed) { reloaded = true; env.reload(); return; }
        stale = false;
      }
      if (reloadWanted) { reloaded = true; env.reload(); return; }
      // The takeover fires 'controller' below, which finishes the job in this same safe moment.
      if (reg?.waiting && env.controlled()) { asked = true; reg.waiting.postMessage({ type: 'dale-activate' }); }
    } catch { /* try again at the next safe moment */ } finally {
      busy = false;
      if (again) { again = false; void run(); }
    }
  };
  settle = (forSchedule = false) => {
    const justOpened = forSchedule && inputs === 0 && env.now() - openedAt < JUST_OPENED_MS;
    if (!env.visible() || justOpened || env.now() - lastInput >= AWAY_MS) void run();
  };
  const lookForNewBuild = () => {
    if (env.now() - checkedAt < CHECK_EVERY_MS) return;
    checkedAt = env.now();
    reg?.update().catch(() => { /* offline: the next check tries again */ });
  };
  env.on('input', () => { lastInput = env.now(); inputs++; });
  env.on('visibility', () => {
    if (!env.visible()) { hiddenAt = env.now(); return; }
    lookForNewBuild();
    if (hiddenAt !== undefined && env.now() - hiddenAt >= AWAY_MS) void run();
  });
  // A new worker took over. The first visit's own worker is not an update, but any takeover after it is.
  // When another page asked for it, this page waits for its own safe moment.
  env.on('controller', () => {
    if (!hadController) { hadController = true; return; }
    stale = true;
    // Only the takeover this page asked for skips the wait; a later one waits for its own safe moment.
    const mine = asked;
    asked = false;
    if (mine) void run(); else settle?.();
  });
  env.every(TICK_MS, () => {
    if (!env.visible()) return;
    lookForNewBuild();
    if (env.now() - lastInput >= AWAY_MS) void run();
  });
  void run(); // just opened
}
