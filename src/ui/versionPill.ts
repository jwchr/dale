import type { Lang } from './i18n';
import { localYmd } from '../domain/time';

/** Owner request 2026-12-02: the top pill shows the version and when it was last updated, in 24-hour time:
 *  "v0.3.512 (12/2 17:42)", or "(2/12 17:42)" in Spanish (day first). */
export function versionPill(lang: Lang, tz: string, builtAt: string = __DALE_BUILT_AT__, version: string = __DALE_VERSION__): string {
  const built = Date.parse(builtAt);
  if (!Number.isFinite(built)) return `v${version}`;
  const d = localYmd(built, tz);
  const day = lang === 'es' ? `${+d.slice(6, 8)}/${+d.slice(4, 6)}` : `${+d.slice(4, 6)}/${+d.slice(6, 8)}`;
  const hm = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(built);
  return `v${version} (${day}\u00a0${hm})`;
}
