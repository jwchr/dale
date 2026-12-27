// Dale moved from jwchr.github.io/dale to dale.jeffchristman.com (D128). A browser keeps saved trips and settings per
// address, so the old address's worker (public/sw.js) sends them along once, after the # where no server sees them.
const MARK = '#dale-move=', OLD_ADDRESS = 'https://jwchr.github.io/';
const KEY = /^(arriba|dale)\.[\w.-]+$/;

/** Saves what the old address sent. Trips saved at this address are never replaced. */
export function takeMovedData(hash: string, referrer: string, store: Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>): number {
  if (!hash.startsWith(MARK) || !referrer.startsWith(OLD_ADDRESS)) return 0;
  let sent: unknown;
  try { sent = JSON.parse(decodeURIComponent(hash.slice(MARK.length))); } catch { return 0; }
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return 0;
  let hasTrips = false, taken = 0;
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith('arriba.favorites.') && store.getItem(key)?.includes('"id"')) hasTrips = true;
  }
  for (const [key, value] of Object.entries(sent)) {
    if (!KEY.test(key) || typeof value !== 'string' || (hasTrips && store.getItem(key) !== null)) continue;
    try { store.setItem(key, value); taken++; } catch { /* A full phone keeps what fit. */ }
  }
  return taken;
}

if (typeof location !== 'undefined' && location.hash?.startsWith(MARK)) {
  try { takeMovedData(location.hash, document.referrer, window.localStorage); } catch { /* Storage is blocked: Dale opens as new. */ }
  history.replaceState(null, '', location.pathname + location.search);
}
