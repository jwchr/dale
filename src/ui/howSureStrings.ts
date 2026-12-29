import type { ServiceDayType } from '../domain/arrivalConfidence';
import type { Lang } from './i18n';

export function howSureHourRange(hour: number, lang: Lang): string {
  const start = hour % 24, end = (hour + 1) % 24;
  // Spanish uses the same "a. m." / "p. m." as every other clock in the app (formatTime12).
  const period = (h: number) => lang === 'es' ? (h < 12 ? 'a. m.' : 'p. m.') : h < 12 ? 'AM' : 'PM';
  const label = (h: number) => {
    const n = h % 12 || 12;
    return lang === 'es' ? `${n === 1 ? 'la' : 'las'} ${n}` : String(n);
  };
  const first = `${label(start)}${period(start) === period(end) ? '' : ` ${period(start)}`}`;
  // Hours 24 and up are the service day's buses after midnight, on the next calendar day (CodeRabbit, #414):
  // "Saturday buses ... between 12 and 1 AM" must not read as early Saturday morning.
  const late = hour >= 24 ? (lang === 'es' ? ' (después de la medianoche)' : ' (after midnight)') : '';
  return `${first}${lang === 'es' ? ' y ' : ' and '}${label(end)} ${period(end)}${late}`;
}

type Days = Record<ServiceDayType, string>;
const en = {
  title: 'How sure are we?',
  at: (stop: string) => `Times at ${stop}, where you get off.`,
  badge: 'Past arrivals', demoBadge: 'Demo',
  loading: 'Checking past arrivals…',
  building: 'Building confidence.',
  buildingCount: (n: number, min: number) => `${n} of ${min} days measured so far for this bus. A pattern appears after ${min} days.`,
  comparedOrdinary: { weekday: 'Based on ordinary weekdays, without storm days.', saturday: 'Based on ordinary Saturdays, without storm days.',
    sunday: 'Based on ordinary Sundays, without storm days.' } satisfies Days,
  comparedPast: (name: string) => `Based on ${name} in past years.`,
  noPast: (name: string) => `No past ${name.replace(/^the /, '')} recorded yet.`,
  noPastHelp: 'Dale! compares holidays and the days around them only with the same days of past years. It began measuring in November 2026.',
  pastCount: (n: number, min: number, name: string) => `${n} of ${min} buses measured so far at this hour on ${name} in past years.`,
  storm: 'Weather warning today: storm days are left out of this history.',
  off: 'Not available yet.',
  offHelp: 'Dale! is measuring when this bus really arrives. The pattern will appear here once it is ready to share.',
  unavailable: 'Past arrivals unavailable right now.',
  unavailableHelp: 'Use the schedule and any live bus report above. Nothing here is guessed.',
  notMeasured: 'Not measured for this trip.',
  notMeasuredHelp: 'Measurements cover NJ Transit’s scheduled times on the lines Dale! follows.',
  mostOften: (range: string) => `Most often ${range.replace(/\.$/, '')}.`,
  share: (pct: number, n: number, days: string) => `${pct}% of ${n} ${days}.`,
  pooled: (n: number, buses: string, range: string) => `Based on ${n} ${buses} scheduled at this stop between ${range}.`,
  when: 'When does it actually arrive?',
  scheduledFor: 'Scheduled for',
  oneMin: '1 min', fiveMin: '5 min', bucketSize: 'Group arrivals by',
  actual: 'Actual arrival', expected: 'Expected arrival', tripsShare: 'Trips / share',
  actualGps: 'Arrival (mostly GPS estimates)',
  trips: (n: number) => (n === 1 ? '1 trip' : `${n} trips`),
  before: (time: string) => `before ${time}`,
  scrollNote: (time: string) => `Scroll through every arrival, through ${time}`,
  recordBook: 'The record book', worst: 'Worst arrival', best: 'Best arrival',
  late: (m: number) => `${m} min late`, early: (m: number) => `${m} min early`, onTime: 'Right on time',
  fictional: 'fictional', demoNote: 'Demo · all sample history',
  measured: (from: string, to: string, days: string) => `${days[0]!.toUpperCase()}${days.slice(1)} measured ${from} to ${to}`,
  /** It never says a bus did not run: NJ Transit may have sent no GPS that day. */
  scheduledDays: (measured: number, scheduled: number, days: string) => `Measured on ${measured} of the last ${scheduled} scheduled ${days}.`,
  source: 'Source: NJ Transit GPS, measured by Dale!',
  explainTitle: 'Confidence explained.',
  explain: 'We look at past arrivals for this route, stop, time of day and type of day. An arrival is the first time NJ Transit\'s own GPS reports the bus stopped at this stop. These are past patterns, not a promise: the data may be incomplete or late.',
  explainGps: 'We look at past arrivals for this route, stop, time of day and type of day. NJ Transit rarely reports a bus stopped at a stop, so most arrivals here are estimated from the bus\'s own GPS positions and can be off by a minute or two. These are past patterns, not a promise: the data may be incomplete or late.',
  days: { weekday: 'weekdays', saturday: 'Saturdays', sunday: 'Sundays and holidays' } satisfies Days,
  buses: { weekday: 'weekday buses', saturday: 'Saturday buses', sunday: 'Sunday and holiday buses' } satisfies Days,
};
const es: typeof en = {
  title: '¿Qué tan seguros estamos?',
  at: (stop: string) => `Horas en ${stop}, donde se baja.`,
  badge: 'Llegadas pasadas', demoBadge: 'Demo',
  loading: 'Revisando llegadas pasadas…',
  building: 'Reuniendo datos.',
  buildingCount: (n, min) => `${n} de ${min} días medidos hasta ahora para este autobús. El patrón aparece después de ${min} días.`,
  comparedOrdinary: { weekday: 'Basado en días laborables normales, sin días de tormenta.', saturday: 'Basado en sábados normales, sin días de tormenta.',
    sunday: 'Basado en domingos normales, sin días de tormenta.' },
  comparedPast: (name) => `Basado en ${name} de años anteriores.`,
  noPast: (name) => `Todavía no hay datos de años anteriores para ${name}.`,
  noPastHelp: 'Dale! compara los feriados y los días cercanos solo con los mismos días de años anteriores. Empezó a medir en noviembre de 2026.',
  pastCount: (n, min, name) => `${n} de ${min} autobuses medidos hasta ahora a esta hora para ${name} de años anteriores.`,
  storm: 'Aviso de mal tiempo hoy: los días de tormenta no cuentan en este historial.',
  off: 'Todavía no disponible.',
  offHelp: 'Dale! está midiendo cuándo llega de verdad este autobús. El patrón aparecerá aquí cuando esté listo para mostrarse.',
  unavailable: 'Llegadas pasadas no disponibles ahora.',
  unavailableHelp: 'Usa el horario y cualquier reporte en vivo de arriba. Aquí no se adivina nada.',
  notMeasured: 'No se mide para este viaje.',
  notMeasuredHelp: 'Las mediciones cubren los horarios de NJ Transit en las líneas que sigue Dale!',
  mostOften: (range) => `Lo más frecuente: ${range.replace(/\.$/, '')}.`,
  share: (pct, n, days) => `${pct}% de ${n} ${days}.`,
  pooled: (n, buses, range) => `Según ${n} ${buses} programados en esta parada entre ${range}${range.endsWith('.') ? '' : '.'}`,
  when: '¿Cuándo llega de verdad?',
  scheduledFor: 'Programado para las',
  oneMin: '1 min', fiveMin: '5 min', bucketSize: 'Agrupar llegadas por',
  actual: 'Llegada real', expected: 'Llegada esperada', tripsShare: 'Viajes / parte',
  actualGps: 'Llegada (casi siempre estimada por GPS)',
  trips: (n) => (n === 1 ? '1 viaje' : `${n} viajes`),
  before: (time) => `antes de ${time}`,
  scrollNote: (time) => `Desliza para ver cada llegada, hasta ${time}`,
  recordBook: 'El libro de récords', worst: 'Peor llegada', best: 'Mejor llegada',
  late: (m) => `${m} min tarde`, early: (m) => `${m} min antes`, onTime: 'Justo a tiempo',
  fictional: 'ficticio', demoNote: 'Demo · historial de muestra',
  measured: (from, to, days) => `${days[0]!.toUpperCase()}${days.slice(1)} medidos del ${from} al ${to}`,
  scheduledDays: (measured, scheduled, days) => `Medido en ${measured} de los últimos ${scheduled} ${days} programados.`,
  source: 'Fuente: GPS de NJ Transit, medido por Dale!',
  explainTitle: 'Cómo se calcula.',
  explain: 'Miramos llegadas pasadas para esta ruta, parada, hora del día y tipo de día. Una llegada es la primera vez que el GPS de NJ Transit reporta el autobús detenido en esta parada. Son patrones pasados, no una promesa: los datos pueden estar incompletos o atrasados.',
  explainGps: 'Miramos llegadas pasadas para esta ruta, parada, hora del día y tipo de día. NJ Transit casi nunca reporta un autobús detenido en una parada, así que la mayoría de estas llegadas se estiman con las posiciones GPS del propio autobús y pueden variar uno o dos minutos. Son patrones pasados, no una promesa: los datos pueden estar incompletos o atrasados.',
  days: { weekday: 'días laborables', saturday: 'sábados', sunday: 'domingos y feriados' },
  buses: { weekday: 'autobuses de lunes a viernes', saturday: 'autobuses de sábado', sunday: 'autobuses de domingo y feriados' },
};
export const howSureStrings = { en, es };
export type HowSureStrings = typeof en;
