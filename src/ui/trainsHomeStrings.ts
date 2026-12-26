import type { Lang } from './i18n';
import { day } from './earlierBusStrings';
import { walkLength } from './rescueStrings';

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
    missed: 'Connection may be missed',
    delay: { onTime: () => 'On time', late: (min: number) => `${min}${NB}min late`, early: (min: number) => `${min}${NB}min early` },
    age: (min: number) => `Live train times from NJ Transit, ${min ? `${min}${NB}min ago` : 'less than a minute ago'}`,
    next: (at: string) => `leaves${NB}${whole(at)}`,
    arrives: (at: string, station: string) => `arrives ${whole(at)} at ${station} station`,
    onFoot: (min: number, metres: number) => `then ${min}${NB}min walk to your stop (${whole(walkLength(metres, 'ft', 'mi'))})`,
    drive: (min: number, metres: number) => `then ${min}${NB}min by car to your stop (${miles(metres)}${NB}mi)`,
    home: (at: string) => `home about ${whole(at)}`,
    intro: (until: string, last: boolean) => `Buses and trains, soonest home first, leaving until ${until}${last ? ', plus the last bus listed on your line' : ''}.`,
    roads: (mapDate: string) => `Walks and drives are timed without live traffic (©${NB}OpenStreetMap, ${day(mapDate, 'en-US')}).`,
    outside: 'Trains are not shown: Dale’s train timetable does not cover this day.',
    noDrive: 'Trains are not shown: no drive time to a station from here.',
    boards: (station: string) => `Train leaves ${station} station`,
    arrivesPenn: 'Arrives at New York Penn Station',
    total: (total: string, train: string) => `Total time: ${total} / ${train} by train`,
    path: {
      summary: (at: string, destination: string) => `Also by PATH: leave by ${whole(at)}, ${destination}`,
      walk: (min: number, distance: number) => `${min}${NB}min walk to PATH at 33rd St (${distance}${NB}mi)`,
      hoboken: 'Hoboken',
      street: '33rd St',
      live: (to: string, at: string, ride: number) => `PATH to ${to} at ${whole(at)}, about ${ride}${NB}min`,
      usual: (to: string, gap: number, ride?: number) => `PATH to ${to} about every ${gap}${NB}min${ride === undefined ? '' : `, about ${ride}${NB}min ride`}`,
      change: (min: number, at: string) => `${min}+${NB}min to change, train leaves Hoboken ${whole(at)}`,
      streetAt: (at: string) => `33rd St about ${whole(at)}`,
      source: (min: number) => `PATH times from the Port Authority, ${min}${NB}min ago. Ride times are Dale’s own estimate.`,
      estimate: 'PATH ride times and gaps are Dale’s own estimate, from boards saved Dec 17 to 23, 2026.',
    },
  },
  es: {
    train: 'Tren',
    leaves: 'El tren sale de New York Penn',
    leaveBy: (at: string, min: number) => `Sal de Port Authority a más tardar a ${laLas(at)}, ${min}${NB}min a pie hasta Penn`,
    change: (min: number) => `${min}${NB}min para cambiar de tren en Secaucus`,
    tight: 'Poco tiempo',
    missed: 'Es posible que pierdas la conexión',
    delay: { onTime: () => 'A tiempo', late: (min: number) => `${min}${NB}min de retraso`, early: (min: number) => `${min}${NB}min de adelanto` },
    age: (min: number) => `Horarios de tren en vivo de NJ Transit, hace ${min ? `${min}${NB}min` : 'menos de un minuto'}`,
    next: (at: string) => `sale a ${laLas(at).replace(' ', NB)}`,
    arrives: (at: string, station: string) => `llega a ${laLas(at)} a la estación de ${station}`,
    onFoot: (min: number, metres: number) => `luego ${min}${NB}min a pie hasta tu parada (${whole(walkLength(metres, 'pies', 'mi'))})`,
    drive: (min: number, metres: number) => `luego ${min}${NB}min en auto hasta tu parada (${miles(metres)}${NB}mi)`,
    home: (at: string) => `en casa cerca de ${laLas(at)}`,
    intro: (until: string, last: boolean) => `Autobuses y trenes, primero el que llega antes a casa, con salida hasta ${`${laLas(until)}${last ? ', más el último autobús que aparece en tu línea' : ''}`.replace(/\.$/, '')}.`,
    roads: (mapDate: string) => `Los tiempos a pie y en auto no incluyen tráfico en vivo (©${NB}OpenStreetMap, ${day(mapDate, 'es-US')}).`,
    outside: 'No se muestran trenes: el itinerario de trenes de Dale no cubre este día.',
    noDrive: 'No se muestran trenes: no hay tiempo de manejo a una estación desde aquí.',
    boards: (station: string) => `El tren sale de la estación de ${station}`,
    arrivesPenn: 'Llega a New York Penn Station',
    total: (total: string, train: string) => `Tiempo total: ${total} / ${train} en tren`,
    path: {
      summary: (at: string, destination: string) => `También en PATH: sal a más tardar a ${laLas(at)}, ${destination}`,
      walk: (min: number, distance: number) => `${min}${NB}min a pie hasta PATH en la calle 33 (${distance}${NB}mi)`,
      hoboken: 'Hoboken',
      street: 'la calle 33',
      live: (to: string, at: string, ride: number) => `PATH a ${to} a ${laLas(at)}, unos ${ride}${NB}min`,
      usual: (to: string, gap: number, ride?: number) => `PATH a ${to} cada ${gap}${NB}min aproximadamente${ride === undefined ? '' : `, unos ${ride}${NB}min de viaje`}`,
      change: (min: number, at: string) => `${min}+${NB}min para cambiar, el tren sale de Hoboken a ${laLas(at)}`,
      streetAt: (at: string) => `calle 33 cerca de ${laLas(at)}`,
      source: (min: number) => `Horarios de PATH de Port Authority, hace ${min}${NB}min. Dale estima los tiempos de viaje.`,
      estimate: 'Dale estima los tiempos de viaje y la frecuencia de PATH con los paneles guardados del 17 al 23 de diciembre de 2026.',
    },
  },
} satisfies Record<Lang, unknown>;
