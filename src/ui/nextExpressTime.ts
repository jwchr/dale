import { addDays, localYmd } from '../domain/time';
import { strings, type Lang } from './i18n';

/** Dates follow the agency's calendar, including overnight service and clock changes. */
export function nextExpressTime(at: number, now: number, tz: string, lang: Lang) {
  const today = localYmd(now, tz), date = localYmd(at, tz);
  const locale = lang === 'es' ? 'es' : 'en-US';
  const time = new Intl.DateTimeFormat(locale, {
    timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(at).replace(/[\u202f\u00a0]/g, ' ');
  const t = strings[lang];
  if (date === today) {
    const remaining = at - now;
    return remaining >= 0 && remaining < 60 * 60_000
      ? `${time} · ${t.inMin(Math.min(59, Math.round(remaining / 60_000)))}`
      : time;
  }
  if (date === addDays(today, 1)) return `${t.tomorrow} ${time}`;
  const day = new Intl.DateTimeFormat(locale, {
    timeZone: tz, weekday: 'short', month: 'short', day: 'numeric',
  }).format(at);
  return `${day}, ${time}`;
}

/** Countdown tile for a bus on another day: "Tomorrow" or a short weekday instead of "2880 min".
 * Buses under two hours away keep their minutes, so an overnight bus at 12:30 AM still counts down. */
export function farDayLabel(at: number, now: number, tz: string, lang: Lang): string | undefined {
  if (at - now < 120 * 60_000) return undefined;
  const today = localYmd(now, tz), date = localYmd(at, tz);
  if (date === today) return undefined;
  if (date === addDays(today, 1)) return strings[lang].tomorrow;
  return new Intl.DateTimeFormat(lang === 'es' ? 'es' : 'en-US', { timeZone: tz, weekday: 'short' }).format(at);
}
