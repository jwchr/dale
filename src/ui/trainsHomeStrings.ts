import type { Lang } from './i18n';
import { day } from './earlierBusStrings';
import { walkLength } from './rescueStrings';

/** By road, so a walk is never timed along a line that is not a street. Up to a mile it is a walk, beyond that a drive. */
export const WALKABLE_M = 1_609;
const miles = (metres: number) => (metres / 1609.344).toFixed(1);
const NB = '\u00a0';
/** Keeps the hour and AM or PM on one line. */
const whole = (time: string) => time.replace(/ /g, NB);
const laLas = (time: string) => `${/^1:/.test(time) ? 'la' : 'las'} ${whole(time)}`;

export const trainsHomeStrings = {
  en: {
    train: 'Train',
    leaves: 'Train leaves New York Penn',
    leaveBy: (at: string, min: number) => `Leave Port Authority by ${whole(at)}, ${min}${NB}min walk to Penn`,
    change: (min: number) => `${min}${NB}min to change trains at Secaucus`,
    tight: 'Tight',
    next: (at: string) => `leaves ${whole(at)}`,
    arrives: (at: string, station: string) => `arrives ${whole(at)} at ${station} station`,
    onFoot: (min: number, metres: number) => `then ${min}${NB}min walk to your stop (${whole(walkLength(metres, 'ft', 'mi'))})`,
    drive: (min: number, metres: number) => `then ${min}${NB}min by car to your stop (${miles(metres)}${NB}mi)`,
    home: (at: string) => `home about ${whole(at)}`,
    intro: (until: string, last: boolean) => `Buses and trains, soonest home first, leaving until ${until}${last ? ', plus the last bus on each route' : ''}. Scheduled times only, not live.`,
    roads: (mapDate: string) => `Walks and drives are timed without live traffic (©${NB}OpenStreetMap, ${day(mapDate, 'en-US')}).`,
    outside: 'Trains are not shown: Dale’s train timetable does not cover this day.',
    noDrive: 'Trains are not shown: no drive time to a station from here.',
    boards: (station: string) => `Train leaves ${station} station`,
    arrivesPenn: 'Arrives at New York Penn Station',
    total: (total: string, train: string) => `Total time: ${total} / ${train} by train`,
  },
  es: {
    train: 'Tren',
    leaves: 'El tren sale de New York Penn',
    leaveBy: (at: string, min: number) => `Sal de Port Authority a más tardar a ${laLas(at)}, ${min}${NB}min a pie hasta Penn`,
    change: (min: number) => `${min}${NB}min para cambiar de tren en Secaucus`,
    tight: 'Poco tiempo',
    next: (at: string) => `sale a ${laLas(at)}`,
    arrives: (at: string, station: string) => `llega a ${laLas(at)} a la estación de ${station}`,
    onFoot: (min: number, metres: number) => `luego ${min}${NB}min a pie hasta tu parada (${whole(walkLength(metres, 'pies', 'mi'))})`,
    drive: (min: number, metres: number) => `luego ${min}${NB}min en auto hasta tu parada (${miles(metres)}${NB}mi)`,
    home: (at: string) => `en casa cerca de ${laLas(at)}`,
    intro: (until: string, last: boolean) => `Autobuses y trenes, primero el que llega antes a casa, con salida hasta ${`${laLas(until)}${last ? ', más el último autobús de cada ruta' : ''}`.replace(/\.$/, '')}. Solo horarios programados, no en vivo.`,
    roads: (mapDate: string) => `Los tiempos a pie y en auto no incluyen tráfico en vivo (©${NB}OpenStreetMap, ${day(mapDate, 'es-US')}).`,
    outside: 'No se muestran trenes: el itinerario de trenes de Dale no cubre este día.',
    noDrive: 'No se muestran trenes: no hay tiempo de manejo a una estación desde aquí.',
    boards: (station: string) => `El tren sale de la estación de ${station}`,
    arrivesPenn: 'Llega a New York Penn Station',
    total: (total: string, train: string) => `Tiempo total: ${total} / ${train} en tren`,
  },
} satisfies Record<Lang, unknown>;
