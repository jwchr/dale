import { chargerAnswer, chargerQuery, type ChargerQuery } from '../src/domain/chargers';
import { readCapped } from './bounded-body';
import { addressKey } from './read-limit';

/** Dale Drive's `NearbyChargers` entrypoint, over a service binding: no public address, and nothing else of that Worker is in reach. */
export interface ChargersEnv { CHARGERS?: { nearby(query: ChargerQuery): Promise<unknown> } }

const DALE_ORIGIN = 'https://jwchr.github.io';
const MINUTE = 60_000, PER_MINUTE = 10, MAX_BYTES = 512;
export const CHARGERS_DEADLINE = 10_000;
const error = (status: number, code: string) => Response.json({ error: code }, { status });

/**
 * Fast chargers near one place. The place comes in the body, never in the address, and is neither stored nor logged; the
 * answer covers that place only. The list is licensed for Dale's own users, so one address gets 10 answers a minute.
 */
export function createChargersHandler(clock = Date.now) {
  const asked = new Map<string, number[]>();
  return async (request: Request, env: ChargersEnv): Promise<Response> => {
    if (request.method !== 'POST') return error(405, 'chargers_method');
    if (request.headers.get('origin') !== DALE_ORIGIN) return error(403, 'chargers_origin');
    const now = clock(), who = addressKey(request.headers.get('cf-connecting-ip') ?? '');
    // Ordered by last request, so old addresses go without scanning the active ones.
    for (const [key, times] of asked) {
      if (times.at(-1)! > now - MINUTE) break;
      asked.delete(key);
    }
    const recent = (asked.get(who) ?? []).filter(time => time > now - MINUTE);
    if (recent.length >= PER_MINUTE) return error(429, 'chargers_limit');
    asked.delete(who);
    asked.set(who, [...recent, now]);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('late')), CHARGERS_DEADLINE); });
    late.catch(() => undefined);
    try {
      let query: ChargerQuery | undefined;
      try {
        const bytes = request.body && await readCapped(request.body, MAX_BYTES, read => Promise.race([read(), late]));
        query = bytes ? chargerQuery(JSON.parse(new TextDecoder().decode(bytes))) : undefined;
      } catch { /* Too long, too slow or not JSON: not a question. */ }
      if (!query) return error(400, 'chargers_invalid');
      if (!env.CHARGERS) return error(503, 'chargers_unavailable');
      const answer = chargerAnswer(await Promise.race([env.CHARGERS.nearby(query), late]));
      if (answer) return Response.json(answer);
      console.warn('chargers_no_answer');
    } catch { console.warn('chargers_failed'); } // The code alone: an error's text could repeat the place.
    finally { clearTimeout(timer); }
    return error(503, 'chargers_unavailable');
  };
}
