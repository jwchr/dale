import type { Lang } from './i18n';

const list = (lang: Lang, lines: readonly string[]) =>
  new Intl.ListFormat(lang === 'es' ? 'es-US' : 'en-US', { type: 'conjunction' }).format(lines);

export const tripNoticeStrings = {
  en: {
    notice: (lines: readonly string[]) => `NJ Transit notice for the ${list('en', lines)}`,
    detour: (lines: readonly string[]) => `NJ Transit detour notice for the ${list('en', lines)}`,
    notices: (n: number) => `${n} NJ Transit notices`,
    detours: (n: number) => `${n} about ${n === 1 ? 'a detour' : 'detours'}`,
    posted: (date: string) => `Posted ${date}`,
    newTab: 'opens NJ Transit',
    tunnelAt: (time: string) => `Port Authority, ${time}`,
    tunnelName: 'Lincoln Tunnel + helix',
    refresh: 'Refresh',
    checking: 'Port Authority, checking…',
    checkFailed: (at: string) => `${at}, could not check again`,
  },
  es: {
    notice: (lines: readonly string[]) => `Aviso de NJ Transit para la ${list('es', lines)}`,
    detour: (lines: readonly string[]) => `Aviso de desvío de NJ Transit para la ${list('es', lines)}`,
    notices: (n: number) => `${n} avisos de NJ Transit`,
    detours: (n: number) => `${n} sobre ${n === 1 ? 'un desvío' : 'desvíos'}`,
    posted: (date: string) => `Publicado el ${date}`,
    newTab: 'abre NJ Transit',
    tunnelAt: (time: string) => `Port Authority, ${time}`,
    tunnelName: 'Lincoln Tunnel + hélice',
    refresh: 'Actualizar',
    checking: 'Port Authority, comprobando…',
    checkFailed: (at: string) => `${at}, no se pudo volver a comprobar`,
  },
};
