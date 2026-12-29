import { EARTH_ROOT_PATH, EARTH_TILE_PATH } from '../domain/earthPaths';

/** One opening of Google's 3D tiles through Dale's server: the root of the tiles, the pass for the rest and Google's own session. */
export interface EarthOpening { root: string; pass: string; session: string; until: number }
let kept: EarthOpening | undefined;
let asking: Promise<EarthOpening | undefined> | undefined;

interface Tile { content?: { uri?: unknown }; children?: Tile[] }
function sessionIn(tile: Tile | undefined): string | undefined {
  const uri = tile?.content?.uri, session = typeof uri === 'string' ? new URLSearchParams(uri.split('?')[1]).get('session') : null;
  if (session) return session;
  for (const child of tile?.children ?? []) { const found = sessionIn(child); if (found) return found; }
  return undefined;
}

/** Google bills each opening, so one is used again until it is nearly over, and two screens never ask at the same moment. Kept in memory only:
 *  Google's terms allow no saved copy. Undefined when Dale's server says no, for whatever reason: the free photos stay. */
export function openEarth(api: string, key: string, fetchImpl: typeof fetch = fetch, clock: () => number = Date.now): Promise<EarthOpening | undefined> {
  if (kept && kept.until - clock() > 10 * 60_000) return Promise.resolve(kept);
  return asking ??= (async () => {
    try {
      const answer = await fetchImpl(new URL(EARTH_ROOT_PATH, api), { method: 'POST', body: JSON.stringify({ key }), credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(25_000) });
      if (!answer.ok) return undefined;
      const { until, pass, root } = await answer.json() as { until?: unknown; pass?: unknown; root?: { root?: Tile } };
      const session = sessionIn(root?.root);
      if (typeof until !== 'number' || typeof pass !== 'string' || !session) return undefined;
      return kept = { until, pass, session, root: JSON.stringify(root) };
    } catch { return undefined; } finally { asking = undefined; }
  })();
}
export const forgetEarth = () => { kept = undefined; };

/** Where Dale's server hands out the tile Google names `url`. */
export function tileAddress(api: string, url: string, { pass, session }: EarthOpening): string {
  const tile = new URL(url), at = new URL(EARTH_TILE_PATH + tile.pathname.slice(1), api);
  at.searchParams.set('session', tile.searchParams.get('session') ?? session);
  at.searchParams.set('pass', pass);
  return at.href;
}
