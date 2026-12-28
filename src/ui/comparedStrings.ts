import type { Lang } from './i18n';

/** The days that are compared only with past years, by the key `dayGroup.ts` gives them. Fits "based on … in past years". */
const names: Record<Lang, Record<string, string>> = {
  en: {
    'new-years-day': 'New Year’s Day', 'day-after-new-years': 'the day after New Year’s', mlk: 'Martin Luther King Jr. Day',
    presidents: 'Presidents’ Day', 'good-friday': 'Good Friday', 'friday-before-memorial': 'the Friday before Memorial Day',
    memorial: 'Memorial Day', juneteenth: 'Juneteenth', 'friday-before-july-4': 'the Friday before July 4', 'july-3': 'July 3',
    'july-4': 'July 4', 'july-5': 'July 5', 'friday-before-labor': 'the Friday before Labor Day', labor: 'Labor Day',
    columbus: 'Columbus Day', veterans: 'Veterans Day', 'wed-before-thanksgiving': 'the day before Thanksgiving',
    thanksgiving: 'Thanksgiving', 'black-friday': 'Black Friday', 'friday-before-christmas': 'the Friday before Christmas',
    'christmas-eve': 'Christmas Eve', christmas: 'Christmas', 'day-after-christmas': 'the day after Christmas',
    'friday-before-new-years': 'the Friday before New Year’s', 'new-years-eve': 'New Year’s Eve', 'christmas-week': 'Christmas week',
  },
  es: {
    'new-years-day': 'el Año Nuevo', 'day-after-new-years': 'el día después de Año Nuevo', mlk: 'el Día de Martin Luther King Jr.',
    presidents: 'el Día de los Presidentes', 'good-friday': 'el Viernes Santo', 'friday-before-memorial': 'el viernes antes del Memorial Day',
    memorial: 'el Memorial Day', juneteenth: 'Juneteenth', 'friday-before-july-4': 'el viernes antes del 4 de julio', 'july-3': 'el 3 de julio',
    'july-4': 'el 4 de julio', 'july-5': 'el 5 de julio', 'friday-before-labor': 'el viernes antes del Día del Trabajo', labor: 'el Día del Trabajo',
    columbus: 'el Día de Colón', veterans: 'el Día de los Veteranos', 'wed-before-thanksgiving': 'el día antes de Acción de Gracias',
    thanksgiving: 'el Día de Acción de Gracias', 'black-friday': 'el Black Friday', 'friday-before-christmas': 'el viernes antes de Navidad',
    'christmas-eve': 'la Nochebuena', christmas: 'la Navidad', 'day-after-christmas': 'el día después de Navidad',
    'friday-before-new-years': 'el viernes antes de Año Nuevo', 'new-years-eve': 'la víspera de Año Nuevo', 'christmas-week': 'la semana de Navidad',
  },
};
/** Undefined for ordinary days and for a key without a text. `compared` is "named:<day>" or "christmas-week:<kind of day>". */
export function comparedName(compared: string, lang: Lang): string | undefined {
  const [kind, day] = compared.split(':');
  const id = kind === 'named' ? day! : kind!;
  return Object.hasOwn(names[lang], id) ? names[lang][id] : undefined;
}
