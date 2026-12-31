// Prices people saw at a charger, and places that aren't available: one list, kept by Dale Drive for everyone who signs in with Google.
import { CHARGER_CHANGE_PATH, CHARGER_SIGN_IN_PATH, CHARGER_SIGN_OUT_PATH, chargerChanged, chargerSignedIn, HIGHEST, HIGHEST_FEE, overlap, seenPrice, typedOf,
  type Charge, type ChargerChange, type ChargerChanged, type SeenPrice, type Typed, type Unit } from '../domain/chargers';
import { chargeStrings as s } from './chargeStrings';

const KEY = 'dale.charge.key.v1', SECRET = 'dale.charge.secret.v1', GUEST = 'dale.charge.guest.v1', WAIT = 15_000;
const read = (name: string) => { try { return localStorage.getItem(name) ?? undefined; } catch { return undefined; } };
/** Whether the phone kept it. */
const keep = (name: string, value: string | undefined) => { try { if (value) localStorage.setItem(name, value); else localStorage.removeItem(name); return true; } catch { return false; } };

/** `ask` until someone has signed in or chosen to look around as a guest. A guest sees public prices only, and the choice is kept on this phone. */
export type Who = { as: 'member'; key: string } | { as: 'guest' } | { as: 'ask' };
export function who(): Who {
  const key = read(KEY);
  return key ? { as: 'member', key } : { as: read(GUEST) ? 'guest' : 'ask' };
}
export const beGuest = () => { keep(KEY, undefined); keep(GUEST, '1'); };
/** Back to the question, after signing out or when a key stops working. */
export const forgetKey = () => { keep(KEY, undefined); keep(GUEST, undefined); };

const text64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** Where to go to sign in, or nothing when this phone can't keep the secret the way back needs. Only the secret's hash leaves. */
export async function signInPage(from = globalThis.location?.origin): Promise<string | undefined> {
  const secret = text64(crypto.getRandomValues(new Uint8Array(32)));
  if (!keep(SECRET, secret)) return undefined;
  const proof = text64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
  // Dale Drive sends the code back to one of Dale's two addresses, both written down there (D147).
  return `https://drive.jeffchristman.com/dale?proof=${proof}${from === 'https://dale.jeffchristman.com' ? '&home=own' : ''}`;
}

const post = (api: string, path: string, body: unknown, fetchImpl: typeof fetch) => fetchImpl(new URL(path, api), { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  signal: AbortSignal.timeout(WAIT), cache: 'no-store', credentials: 'omit', redirect: 'error' });
/** Trades the code Google's sign-in brought back for a key, and keeps it. False when that didn't work: signing in again gets a new code. */
export async function finishSignIn(api: string, code: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const secret = read(SECRET);
  keep(SECRET, undefined);
  if (!secret) return false;
  try {
    const response = await post(api, CHARGER_SIGN_IN_PATH, { code, secret }, fetchImpl), said = response.ok ? chargerSignedIn(await response.json()) : undefined;
    if (!said?.ok || !keep(KEY, said.key)) return false;
    keep(GUEST, undefined);
    return true;
  } catch { return false; }
}
/** Ends the key at Dale Drive too. Out of reach, it ends there by itself in 90 days; this phone forgets it either way. */
export async function signOut(api: string, key: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  forgetKey();
  try { await post(api, CHARGER_SIGN_OUT_PATH, { key }, fetchImpl); } catch { /* Forgotten here all the same. */ }
}

type Without<T> = T extends unknown ? Omit<T, 'key'> : never;
export type Change = Without<ChargerChange>;
export type Changed = ChargerChanged | { ok: false; why: 'busy' | 'failed' };
export async function sendChange(api: string, change: ChargerChange, fetchImpl: typeof fetch = fetch): Promise<Changed> {
  try {
    const response = await post(api, CHARGER_CHANGE_PATH, change, fetchImpl);
    if (response.status === 429) return { ok: false, why: 'busy' };
    return (response.ok ? chargerChanged(await response.json()) : undefined) ?? { ok: false, why: 'failed' };
  } catch { return { ok: false, why: 'failed' }; }
}

const OLD_PRICES = 'dale.charge.seen.v1', OLD_OFF = 'dale.charge.off.v1';
const entries = (key: string): [string, unknown][] => {
  try { return Object.entries(JSON.parse(localStorage.getItem(key) ?? '{}') as object ?? {}); } catch { return []; }
};
/** One kept before Dec 29, 2026: a price per kWh or minute, with a flat fee and one by the minute. */
function upgrade(value: unknown): SeenPrice | undefined {
  const { price, per, session, min, at } = (value ?? {}) as Record<string, unknown>;
  return seenPrice({ power: [{ rate: price, unit: per }], ...(min !== undefined && { session: [{ rate: min, unit: 'min' }] }), ...(session !== undefined && { connect: session }), at });
}
/** What this phone kept to itself before there was one list, waiting to be shared. */
export const leftovers = (): Change[] => [
  ...entries(OLD_PRICES).flatMap(([id, value]) => { const seen = upgrade(value); return seen ? [{ id, price: typedOf(seen)!, at: seen.at }] : []; }),
  ...entries(OLD_OFF).flatMap(([id, name]) => typeof name === 'string' && name ? [{ id, off: true }] : []),
];
export function dropLeftover(change: Change): void {
  const key = 'off' in change ? OLD_OFF : OLD_PRICES;
  try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries(key).filter(([id]) => id !== change.id)))); } catch { /* It is offered again next time, and sharing it twice changes nothing. */ }
}

/** What someone typed, in dollars and whole cents, or undefined to ask for it again. */
export function typedPrice(text: string, most = HIGHEST.kWh): number | undefined {
  const plain = text.trim().replace(/^\$/, '').replace(',', '.');
  return /^(\d+\.?\d*|\.\d+)$/.test(plain) && Number(plain) <= most ? Math.round(Number(plain) * 100) / 100 : undefined;
}

/** One charge as it stands in the form, and the whole form. */
export interface Row { rate: string; unit: Unit; from: string; to: string }
export interface FormText { power: Row[]; session: Row[]; connect: string; member: string }
/** The box to look at again. */
export type Box = `${'power' | 'session'}-${number}-${'rate' | 'from' | 'to'}` | 'connect' | 'member';
/** What the form holds as one price, or which box to look at again and why. */
export function readForm(text: FormText): { price: Typed } | { ask: Box; why: string } {
  const price: Partial<Typed> = {};
  for (const name of ['power', 'session'] as const) {
    const list: Charge[] = [];
    let bare: number | undefined;
    for (const [i, { rate: typed, unit, from, to }] of text[name].entries()) {
      const box = (which: 'rate' | 'from' | 'to'): Box => `${name}-${i}-${which}`;
      if (!typed.trim()) {
        if (from || to) return { ask: box('rate'), why: s.hoursNeed };
        continue; // an empty row says nothing
      }
      const rate = typedPrice(typed, HIGHEST[unit]);
      if (rate === undefined) return { ask: box('rate'), why: s.typeLike };
      if (!from !== !to) return { ask: box(from ? 'to' : 'from'), why: s.bothTimes };
      if (from && from === to) return { ask: box('to'), why: s.sameTimes };
      if (!from) bare ??= i;
      if (list.length && bare !== undefined) return { ask: `${name}-${bare}-from`, why: s.eachHours };
      if (from && list.some(other => overlap(other.hours, [from, to]))) return { ask: box('from'), why: s.overlaps };
      list.push({ rate, unit, ...(from && { hours: [from, to] as [string, string] }) });
    }
    if (list.length) price[name] = list; else if (name === 'power') return { ask: 'power-0-rate', why: s.needsPower };
  }
  for (const name of ['connect', 'member'] as const) {
    if (!text[name].trim()) continue;
    const fee = typedPrice(text[name], HIGHEST_FEE);
    if (fee === undefined) return { ask: name, why: s.typeLike };
    price[name] = fee;
  }
  return { price: price as Typed };
}
export type { SeenPrice, Typed };
