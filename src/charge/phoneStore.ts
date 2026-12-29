// A few things kept by station on this phone, like prices the rider saw. They say where someone was, and when, so they are never sent.
export type Kept<T> = Readonly<Record<string, T>>;

export function phoneStore<T>(key: string, real: (value: unknown) => boolean) {
  /** All of them, when the phone refused to keep the last change: they last until Dale closes, whichever tab is open. */
  let unkept: Kept<T> | undefined;
  const read = (): Kept<T> => {
    if (unkept) return unkept;
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
      return Object.fromEntries(Object.entries(saved ?? {}).filter(([, value]) => real(value))) as Kept<T>;
    } catch { return {}; } // Private mode, or damaged: as if there were none.
  };
  /** Puts this one in, or takes it out. Read again first, so what another open Dale added or removed stands. Says whether the phone kept it. */
  const keep = (id: string, value: T | undefined): { all: Kept<T>; kept: boolean } => {
    const all = Object.fromEntries(Object.entries(read()).filter(([other]) => other !== id));
    if (value !== undefined) all[id] = value;
    try { localStorage.setItem(key, JSON.stringify(all)); unkept = undefined; } catch { unkept = all; }
    return { all, kept: !unkept };
  };
  return { read, keep };
}
