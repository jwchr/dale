// Whether this phone is refusing to save something Dale tried to keep (full, or blocked by private browsing).
import { useSyncExternalStore } from 'react';

const refused = new Set<string>(), listeners = new Set<() => void>();

/** Note how the last save of `key` went. A later save that works takes the warning away again. */
export function noteSave(key: string, ok: boolean): void {
  const before = refused.size > 0;
  if (ok) refused.delete(key); else refused.add(key);
  // Later, not now: a save can happen while React is drawing another part of the screen.
  if (before !== refused.size > 0) queueMicrotask(() => { for (const listener of listeners) listener(); });
}

/** Save, note how it went, and still throw, so each caller keeps its own handling.
 *  Takes a function because a browser that blocks storage throws as soon as `window.localStorage` is read. */
export function setItemNoted(storage: () => Pick<Storage, 'setItem'> | undefined, key: string, value: string): void {
  try {
    const open = storage();
    if (!open) throw new Error('This browser blocks saving.');
    open.setItem(key, value);
  } catch (error) { noteSave(key, false); throw error; }
  noteSave(key, true);
}

export const saveRefused = () => refused.size > 0;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const useSaveRefused = () => useSyncExternalStore(subscribe, saveRefused);
