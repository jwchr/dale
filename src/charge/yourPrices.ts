// Prices the rider saw at a charger and typed in. They stay on this phone: where someone was, and when, is never sent.
import type { Charger } from '../domain/chargers';

export interface Typed { price: number; per: 'kWh' | 'min' }
export interface YourPrice extends Typed { /** When it was typed in. */ at: number }
export type YourPrices = Readonly<Record<string, YourPrice>>;
const KEPT = 'dale.charge.seen.v1', HIGHEST = 5, LAST_DATE = 8.64e15;

const real = (p: Partial<YourPrice> | null) => !!p && typeof p.price === 'number' && p.price >= 0 && p.price <= HIGHEST
  && (p.per === 'kWh' || p.per === 'min') && typeof p.at === 'number' && p.at > 0 && p.at <= LAST_DATE;

export function yourPrices(): YourPrices {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEPT) ?? '{}');
    return Object.fromEntries(Object.entries(saved ?? {}).filter(([, p]) => real(p as Partial<YourPrice>))) as YourPrices;
  } catch { return {}; } // Private mode, or damaged: as if none were typed.
}

/** False once the phone has refused to keep one: until it keeps one again, what is on screen counts too. */
let keeps = true;
/** All of them with this one put in, or taken out, and whether the phone kept it. What the phone holds is read again first, so what another open Dale added or removed stands. */
export function keepYourPrice(all: YourPrices, id: string, price: YourPrice | undefined): { all: YourPrices; kept: boolean } {
  const next = Object.fromEntries(Object.entries(keeps ? yourPrices() : { ...all, ...yourPrices() }).filter(([other]) => other !== id));
  if (price) next[id] = price;
  try { localStorage.setItem(KEPT, JSON.stringify(next)); keeps = true; } catch { keeps = false; }
  return { all: next, kept: keeps };
}

/** What someone typed, in dollars and whole cents. Over $5 is cents typed as dollars, or a whole bill, so it is asked for again. */
export function typedPrice(text: string): number | undefined {
  const plain = text.trim().replace(/^\$/, '').replace(',', '.');
  return /^(\d+\.?\d*|\.\d+)$/.test(plain) && Number(plain) <= HIGHEST ? Math.round(Number(plain) * 100) / 100 : undefined;
}

/** Per kWh, except at the few places the list prices only by the minute. */
export const pricedPer = (r: Charger): YourPrice['per'] => r.price === null && r.perMin !== null ? 'min' : 'kWh';
