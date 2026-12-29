import { chargerAnswer, chargerChange, chargerChanged, chargerQuery, chargerSignedIn, chargerSignIn, chargerSignOut, CHARGER_CHANGE_PATH, CHARGER_SIGN_IN_PATH, CHARGER_SIGN_OUT_PATH, CHARGERS_PATH,
  type ChargerChange, type ChargerQuery, type ChargerSignIn } from '../src/domain/chargers';
import { readCapped } from './bounded-body';
import { tooManyRequests, type RateLimiter } from './read-limit';

/** Dale Drive's `NearbyChargers` entrypoint, over a service binding: no public address, four methods, and nothing else of that Worker is in reach. */
export interface ChargersEnv {
  CHARGERS?: { nearby(query: ChargerQuery): Promise<unknown>; change(change: ChargerChange): Promise<unknown>; signIn(ask: ChargerSignIn): Promise<unknown>; signOut(key: string): Promise<unknown> };
  PUBLIC_READS?: RateLimiter;
}

const DALE_ORIGIN = 'https://jwchr.github.io';
const MAX_BYTES = 2048; // the longest price there is, with twelve parts and their hours, is about 1,000
/** 30 of the 300 a minute in wrangler.jsonc: 10 answers a minute. */
const share = (name: string) => ({ name, delta: 30 });
export const CHARGERS_DEADLINE = 10_000;
const error = (status: number, code: string) => Response.json({ error: code }, { status });

/**
 * Fast chargers near one place. The place comes in the body, never in the address, and is neither stored nor logged; the
 * answer covers that place only. The list is licensed for Dale's own users, so one address gets about 10 answers a minute.
 */
export const chargers = (request: Request, env: ChargersEnv) => answer(request, env, 'chargers', chargerQuery, (drive, query) => drive.nearby(query), chargerAnswer);
/** A price someone saw, or a place that isn't available, for the one list everybody shares. Dale Drive checks the key; it is never logged here. */
export const changeCharger = (request: Request, env: ChargersEnv) => answer(request, env, 'charger-changes', chargerChange, (drive, change) => drive.change(change), chargerChanged);
/** The code Google's sign-in sent back, for a key. Neither is ever logged here. */
const signInCharger = (request: Request, env: ChargersEnv) => answer(request, env, 'charger-sign-in', chargerSignIn, (drive, ask) => drive.signIn(ask), chargerSignedIn);
const signOutCharger = (request: Request, env: ChargersEnv) => answer(request, env, 'charger-sign-in', chargerSignOut, (drive, key) => drive.signOut(key), said => (said as { ok?: unknown } | null)?.ok === true ? { ok: true } : undefined);

/** Everything the Charge tab asks for, by its path. */
export const chargerRoutes: Readonly<Record<string, typeof chargers>> = { [CHARGERS_PATH]: chargers, [CHARGER_CHANGE_PATH]: changeCharger, [CHARGER_SIGN_IN_PATH]: signInCharger, [CHARGER_SIGN_OUT_PATH]: signOutCharger };

async function answer<Ask, Answer>(request: Request, env: ChargersEnv, name: string, read: (value: unknown) => Ask | undefined, ask: (drive: NonNullable<ChargersEnv['CHARGERS']>, asked: Ask) => Promise<unknown>, check: (value: unknown) => Answer | undefined): Promise<Response> {
  if (request.method !== 'POST') return error(405, 'chargers_method');
  if (request.headers.get('origin') !== DALE_ORIGIN) return error(403, 'chargers_origin');
  if (await tooManyRequests(request, env.PUBLIC_READS, share(name))) return error(429, 'chargers_limit');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('late')), CHARGERS_DEADLINE); });
  late.catch(() => undefined);
  try {
    let asked: Ask | undefined;
    try {
      const bytes = request.body && await readCapped(request.body, MAX_BYTES, chunk => Promise.race([chunk(), late]));
      asked = bytes ? read(JSON.parse(new TextDecoder().decode(bytes))) : undefined;
    } catch { /* Too long, too slow or not JSON: not a question. */ }
    if (!asked) return error(400, 'chargers_invalid');
    if (!env.CHARGERS) return error(503, 'chargers_unavailable');
    const said = check(await Promise.race([ask(env.CHARGERS, asked), late]));
    if (said) return Response.json(said);
    console.warn('chargers_no_answer');
  } catch { console.warn('chargers_failed'); } // The code alone: an error's text could repeat the place or a key.
  finally { clearTimeout(timer); }
  return error(503, 'chargers_unavailable');
}
