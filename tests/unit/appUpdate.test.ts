// The update watcher against a stand-in browser: when it lets a new build take over, and when it reloads.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateEnv } from '../../src/data/appUpdate';

type Mod = typeof import('../../src/data/appUpdate');
let mod: Mod;
let now: number, visible: boolean, controlled: boolean, pageChanged: boolean, otherTabHolds: boolean;
let reloads: number, posted: unknown[], updates: number;
let listeners: Record<string, (() => void)[]>;
let ticks: (() => void)[];
let waiting: boolean;
/** When set, stands in for the page comparison so a test can keep it waiting. */
let pageCheck: (() => Promise<boolean>) | undefined;

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const fire = async (type: 'visibility' | 'input' | 'controller') => { for (const fn of listeners[type] ?? []) fn(); await flush(); };
const tick = async (ms: number) => { now += ms; for (const fn of ticks) fn(); await flush(); };
/** The app script the served page names, when it is newer than this page's; and the ones this tab already tried. */
let served: string | undefined, scriptCheck: (() => Promise<string | undefined>) | undefined;
let tried: Set<string>;
let installing: { state: string; addEventListener(type: 'statechange', fn: () => void): void } | null;
let found: (() => void)[];
/** The browser downloads a new worker, and is done with it `ms` later. */
const install = async (ms: number) => {
  const done: (() => void)[] = [];
  installing = { state: 'installing', addEventListener: (_type, fn) => { done.push(fn); } };
  for (const fn of found) fn();
  now += ms;
  installing.state = 'installed'; waiting = true;
  for (const fn of done) fn();
  await flush();
};
const reg = {
  get installing() { return installing; },
  addEventListener: (_type: 'updatefound', fn: () => void) => { found.push(fn); },
  get waiting() { return waiting ? { postMessage: (m: unknown) => { posted.push(m); } } : null; },
  update: async () => { updates++; },
};
function env(): UpdateEnv {
  return {
    now: () => now,
    visible: () => visible,
    controlled: () => controlled,
    free: async () => !otherTabHolds,
    pageChanged: () => pageCheck ? pageCheck() : Promise.resolve(pageChanged),
    newScript: () => scriptCheck ? scriptCheck() : Promise.resolve(served),
    firstTry: (script) => !tried.has(script) && !!tried.add(script),
    reload: () => { reloads++; },
    on: (type, fn) => { (listeners[type] ??= []).push(fn); },
    every: (_ms, fn) => { ticks.push(fn); },
  };
}
/** A real hold from this page: `free` in the browser also counts this page's own holds. */
const start = async (withReg = true) => {
  const e = env();
  let own = 0;
  const hold = () => { own++; const release = mod.holdUpdates(); return () => { own--; release(); }; };
  e.free = async () => own === 0 && !otherTabHolds;
  mod.watchForUpdates(withReg ? reg : undefined, e);
  await flush();
  return hold;
};

beforeEach(async () => {
  vi.resetModules();
  mod = await import('../../src/data/appUpdate');
  now = 1_000_000; visible = true; controlled = true; pageChanged = true; otherTabHolds = false;
  reloads = 0; posted = []; updates = 0; listeners = {}; ticks = []; waiting = false; pageCheck = undefined;
  served = undefined; scriptCheck = undefined; tried = new Set(); installing = null; found = [];
});

describe('app update watcher', () => {
  it('at open lets a waiting build take over, then reloads a page from the older build once', async () => {
    waiting = true;
    await start();
    expect(posted).toEqual([{ type: 'dale-activate' }]);
    expect(reloads).toBe(0); // nothing reloads until the new worker is in control
    await fire('controller');
    expect(reloads).toBe(1);
    await fire('controller');
    await tick(120_000);
    expect(reloads).toBe(1);
  });

  it('does not reload a page that already runs the new build', async () => {
    waiting = true; pageChanged = false;
    await start();
    await fire('controller');
    await tick(120_000);
    expect(reloads).toBe(0);
  });

  it('never swaps or reloads while a bus is followed, here or in another tab, and catches up after', async () => {
    waiting = true;
    const hold = await start();
    posted = [];
    const release = hold();
    mod.reloadWhenSafe();
    await tick(120_000);
    expect(posted).toEqual([]);
    expect(reloads).toBe(0);
    release();
    otherTabHolds = true;
    await tick(120_000);
    expect(reloads).toBe(0);
    otherTabHolds = false;
    await tick(30_000);
    expect(reloads).toBe(1);
  });

  it('treats the first visit\'s own worker as no update', async () => {
    controlled = false; waiting = true;
    await start();
    expect(posted).toEqual([]);
    controlled = true;
    await fire('controller');
    expect(reloads).toBe(0);
  });

  it('a page that began on its first visit still picks up a later build', async () => {
    controlled = false;
    await start();
    controlled = true;
    await fire('controller'); // its own first worker
    waiting = true;
    await tick(mod.AWAY_MS);
    expect(posted).toEqual([{ type: 'dale-activate' }]);
    await fire('controller'); // the new build took over
    expect(reloads).toBe(1);
  });

  it('when another tab brought the new build in, waits until this page is untouched for a minute', async () => {
    await start();
    await fire('input');
    await fire('controller');
    expect(reloads).toBe(0);
    await tick(30_000);
    await fire('input'); // still in use
    await tick(30_000);
    expect(reloads).toBe(0);
    await tick(60_000);
    expect(reloads).toBe(1);
  });

  it('reloads for a changed schedule only at a safe moment', async () => {
    await start(false);
    await fire('input');
    mod.reloadWhenSafe();
    await flush();
    expect(reloads).toBe(0); // the rider just tapped
    visible = false;
    await fire('visibility');
    now += 61_000;
    visible = true;
    await fire('visibility'); // back after a minute away
    expect(reloads).toBe(1);
  });

  it('reloads for a changed schedule right away when Dale was just opened and not touched yet', async () => {
    await start(false);
    now += 5_000;
    mod.reloadWhenSafe();
    await flush();
    expect(reloads).toBe(1);
  });

  it('waits when the untouched page has been open for a while, or a bus is followed', async () => {
    const hold = await start(false);
    const release = hold();
    mod.reloadWhenSafe();
    await flush();
    expect(reloads).toBe(0); // following a bus
    now += 20_000;
    release();
    mod.reloadWhenSafe();
    await flush();
    expect(reloads).toBe(0); // someone may be reading it
    await tick(40_000);
    expect(reloads).toBe(1);
  });

  it('takes over on returning after a minute away, not on a quick app switch', async () => {
    await start();
    waiting = true; // installed while the app was open
    await fire('input');
    visible = false; await fire('visibility');
    now += 5_000;
    visible = true; await fire('visibility');
    expect(posted).toEqual([]);
    visible = false; await fire('visibility');
    now += 61_000;
    visible = true; await fire('visibility');
    expect(posted).toEqual([{ type: 'dale-activate' }]);
  });

  it('holds the reload when the rider touches the app or follows a bus while the page is compared, then catches up', async () => {
    waiting = true;
    const hold = await start();
    let answer!: (changed: boolean) => void;
    pageCheck = () => new Promise((resolve) => { answer = resolve; });
    await fire('controller'); // the comparison begins and has not answered yet
    await fire('input');
    answer(true); await flush();
    expect(reloads).toBe(0);
    await tick(61_000); // untouched for a minute: compares again
    const release = hold();
    answer(true); await flush();
    expect(reloads).toBe(0);
    release();
    pageCheck = undefined;
    await tick(61_000);
    expect(reloads).toBe(1);
  });

  it('does not reload for a new schedule when the rider started following a bus while the page was compared', async () => {
    const hold = await start();
    let answer!: (changed: boolean) => void;
    pageCheck = () => new Promise((resolve) => { answer = resolve; });
    await tick(61_000);
    mod.reloadWhenSafe();
    await fire('controller'); // a build another tab brought in: compare at the next safe moment
    await tick(61_000);
    const release = hold();
    answer(false); await flush(); // this page already runs that build, but a bus is now followed
    expect(reloads).toBe(0);
    release();
    pageCheck = undefined; pageChanged = false;
    await tick(61_000);
    expect(reloads).toBe(1);
  });

  it('a later takeover from another tab is not rushed by an earlier request of this page', async () => {
    waiting = true; pageChanged = false;
    await start();
    expect(posted).toEqual([{ type: 'dale-activate' }]);
    waiting = false; // the worker it asked for took over
    await fire('controller'); // this page runs that build already
    expect(reloads).toBe(0);
    pageChanged = true;
    await fire('input'); // the rider is using the app
    await fire('controller'); // days later another tab brought in a newer build
    expect(reloads).toBe(0);
    await tick(61_000);
    expect(reloads).toBe(1);
  });

  it('looks for a new build when the app is seen again, at most every ten minutes', async () => {
    await start();
    visible = false; await fire('visibility');
    now += 5 * 60_000;
    visible = true; await fire('visibility');
    expect(updates).toBe(0);
    now += 6 * 60_000;
    await fire('visibility');
    expect(updates).toBe(1);
    await tick(30_000);
    expect(updates).toBe(1);
  });

  const away = async (ms: number) => { visible = false; await fire('visibility'); now += ms; visible = true; await fire('visibility'); };

  it('coming back after a deploy, reloads into the new app at once, before the new worker is even downloaded', async () => {
    await start();
    await fire('input');
    served = 'index-new.js';
    await away(30_000); // a quick app switch changes nothing
    expect(reloads).toBe(0);
    await away(60_000);
    expect(reloads).toBe(1);
    expect(updates).toBeGreaterThan(0);
  });

  it('opened from a saved old page, reloads into the new app at once, and only once if the old page comes back', async () => {
    served = 'index-new.js';
    await start();
    expect(reloads).toBe(1);
    // The reload brought the saved old page again (slow network): a fresh start in the same tab.
    listeners = {}; ticks = [];
    await start();
    await away(60_000);
    await tick(120_000);
    expect(reloads).toBe(1);
  });

  it('does not reload into the new app under a touch, or while a bus is followed', async () => {
    let answer!: (script: string) => void;
    scriptCheck = () => new Promise((resolve) => { answer = resolve; });
    const hold = await start();
    await fire('input');
    answer('index-new.js'); await flush();
    expect(reloads).toBe(0);
    scriptCheck = undefined; served = 'index-new.js';
    const release = hold();
    await away(60_000);
    expect(reloads).toBe(0);
    release();
    await tick(61_000);
    expect(reloads).toBe(1);
  });

  it('a build that finishes downloading while the page is compared does not take over under a touch or a followed bus', async () => {
    for (const interrupt of ['touch', 'bus', 'touch after the download'] as const) {
      let answer!: (script?: string) => void;
      listeners = {}; ticks = []; found = []; posted = []; waiting = false; tried = new Set();
      scriptCheck = () => new Promise((resolve) => { answer = resolve; });
      const hold = await start();
      const release = interrupt === 'bus' ? hold() : undefined;
      if (interrupt === 'touch') await fire('input');
      await install(1_000);
      if (interrupt === 'touch after the download') await fire('input');
      answer('index-new.js'); await flush();
      expect(posted, interrupt).toHaveLength(0);
      expect(reloads, interrupt).toBe(0);
      release?.();
      await tick(61_000);
      expect(posted, interrupt).toHaveLength(1);
    }
  });

  it('lets a build that finishes downloading just after the app was opened take over, unless it was touched', async () => {
    await start();
    await install(5_000);
    expect(posted).toHaveLength(1);
    await fire('controller');
    expect(reloads).toBe(1);
  });

  it('a build that finishes downloading under a touch waits for a minute without one', async () => {
    await start();
    await fire('input');
    await install(5_000);
    expect(posted).toHaveLength(0);
    await tick(60_000);
    expect(posted).toHaveLength(1);
  });

  it('a build that finishes downloading long after the app was opened waits too', async () => {
    await start();
    await install(25_000);
    expect(posted).toHaveLength(0);
  });

  it('reads the app script a page names', () => {
    expect(mod.entryScript('<script type="module" crossorigin src="/dale/assets/index-D6mlzTBf.js"></script>')).toBe('index-D6mlzTBf.js');
    expect(mod.entryScript('<html>sign in to wifi</html>')).toBeUndefined();
  });
});
