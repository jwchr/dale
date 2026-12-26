import type { Lang } from './i18n';

/** By road, so a walk is never timed along a line that is not a street. Up to a mile it is a walk, beyond that a drive. */
export const WALKABLE_M = 1_609;
const miles = (metres: number) => (metres / 1609.344).toFixed(1);

export const trainsHomeStrings = {
  en: {
    leaves: (min: number) => `from New York Penn, ${min} min walk`,
    arrives: (at: string, station: string) => `arrives ${at} at ${station} station`,
    change: (min: number, tight: boolean) => `Change at Secaucus, ${min} min${tight ? ' (tight)' : ''}`,
    onFoot: (min: number, metres: number) => `then ${min} min walk to your stop (${miles(metres)} mi)`,
    drive: (min: number, metres: number) => `then ${min} min by car to your stop (${miles(metres)} mi)`,
    intro: (until: string, last: boolean) => `Buses and trains, soonest home first, leaving until ${until}${last ? ', plus the last bus on each route' : ''}. Scheduled times only, not live.`,
    outside: 'Trains are not shown: Dale’s train timetable does not cover this day.',
    noDrive: 'Trains are not shown: no drive time to a station from here.',
    boards: (station: string) => `Train leaves ${station} station`,
    arrivesPenn: 'Arrives at New York Penn Station',
    total: (total: string, train: string) => `Total time: ${total} / ${train} by train`,
  },
  es: {
    leaves: (min: number) => `desde New York Penn, a ${min} min a pie`,
    arrives: (at: string, station: string) => `llega a las ${at} a la estación ${station}`,
    change: (min: number, tight: boolean) => `Transbordo en Secaucus, ${min} min${tight ? ' (justo)' : ''}`,
    onFoot: (min: number, metres: number) => `luego ${min} min a pie hasta tu parada (${miles(metres)} mi)`,
    drive: (min: number, metres: number) => `luego ${min} min en auto hasta tu parada (${miles(metres)} mi)`,
    intro: (until: string, last: boolean) => `Autobuses y trenes, primero el que llega antes a casa, con salida hasta las ${until}${last ? ', más el último autobús de cada ruta' : ''}. Solo horarios programados, no en vivo.`,
    outside: 'No se muestran trenes: el itinerario de trenes de Dale no cubre este día.',
    noDrive: 'No se muestran trenes: no hay tiempo de manejo a una estación desde aquí.',
    boards: (station: string) => `El tren sale de la estación ${station}`,
    arrivesPenn: 'Llega a New York Penn Station',
    total: (total: string, train: string) => `Tiempo total: ${total} / ${train} en tren`,
  },
} satisfies Record<Lang, unknown>;
