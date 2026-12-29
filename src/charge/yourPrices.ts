// Prices the rider saw at a charger and typed in, and places they took off the list. They stay on this phone.
import { phoneStore, type Kept } from './phoneStore';

export interface Typed {
  price: number; per: 'kWh' | 'min';
  /** Fees on top, in dollars. Missing when none was typed: the list's own then stays. 0 says there is none. */
  session?: number; min?: number;
}
export interface YourPrice extends Typed { /** When it was typed in. */ at: number }
export type YourPrices = Kept<YourPrice>;
const HIGHEST = 5, LAST_DATE = 8.64e15;

/** The most a session fee can be. Over $5 for a kWh or a minute is cents typed as dollars, or a whole bill. */
export const HIGHEST_SESSION = 20;
const upTo = (most: number, n: unknown) => typeof n === 'number' && n >= 0 && n <= most;
const real = (p: Partial<YourPrice> | null) => !!p && upTo(HIGHEST, p.price)
  && (p.session === undefined || upTo(HIGHEST_SESSION, p.session)) && (p.min === undefined || upTo(HIGHEST, p.min))
  && (p.per === 'kWh' || p.per === 'min') && typeof p.at === 'number' && p.at > 0 && p.at <= LAST_DATE;
export const { read: yourPrices, keep: keepYourPrice } = phoneStore<YourPrice>('dale.charge.seen.v1', value => real(value as Partial<YourPrice> | null));

/** Places the rider marked as not available, like one for employees only, by name so they can be put back. */
export const { read: placesOff, keep: keepOff } = phoneStore<string>('dale.charge.off.v1', name => typeof name === 'string' && !!name);

/** What someone typed, in dollars and whole cents, or undefined to ask for it again. */
export function typedPrice(text: string, most = HIGHEST): number | undefined {
  const plain = text.trim().replace(/^\$/, '').replace(',', '.');
  return /^(\d+\.?\d*|\.\d+)$/.test(plain) && Number(plain) <= most ? Math.round(Number(plain) * 100) / 100 : undefined;
}
