import { spanEn, spanEs } from './span';
/** Spanish for the status words NJ Transit RailData posts (seen live: BOARDING, All Aboard, CANCELLED, "in 6 Min").
 * A word not listed here is shown exactly as NJ Transit sent it, never guessed. */
const RAIL_STATUS_ES: Record<string, string> = {
  'BOARDING': 'Abordando', 'ALL ABOARD': 'Última llamada', 'CANCELLED': 'Cancelado', 'CANCELED': 'Cancelado',
  'DELAYED': 'Con retraso', 'ON TIME': 'A tiempo', 'STAND BY': 'En espera', 'STANDBY': 'En espera',
};
export function railStatusEs(raw: string): string {
  const key = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  const known = RAIL_STATUS_ES[key];
  if (known) return known;
  const soon = /^IN (\d{1,3}) MIN$/.exec(key);
  return soon ? `En ${soon[1]} min` : raw;
}

export const railEn = {
  live: {
    badge: 'LIVE · NJ TRANSIT', board: (station: string) => `${station} · Departures`, time: 'Time', train: 'Train', to: 'To', track: 'Track',
    trainNo: (id: string) => `Train ${id}`, trackNo: (track: string) => `Track ${track}`, noTrack: 'Track not posted',
    status: (raw: string) => raw,
    late: (min: number) => `${min} min late`, age: (min: number) => min < 1 ? 'Updated less than a minute ago' : `Updated ${spanEn(min)} ago`,
    stale: (min: number) => `Not updated for ${spanEn(min)}. These times may be out of date.`,
    empty: 'NJ Transit lists no departures here right now.', emptyIn: 'NJ Transit lists no trains toward New York here right now.', unavailableOne: (station: string) => `${station}: live times unavailable right now.`, unavailable: 'Live train times unavailable right now.',
    sample: 'Sample timetable (examples, not current service)',
    source: 'Times, tracks and status come from NJ Transit RailData, checked about once a minute. They can lag NJ Transit\u2019s own boards; no connection is guaranteed. Check the station board before boarding.',
    percentFull: (percent: number) => `${percent}% full`, counted: (min: number) => min < 1 ? 'NJ Transit count, less than a minute ago' : `NJ Transit count, ${spanEn(min)} ago`,
    carsKey: 'Percent full, front to back',
    carsLabel: (cars: number[]) => `Front to back: ${cars.map((percent, i) => `car ${i + 1}, ${percent}% full`).join('; ')}`,
    stations: { AS: 'Anderson Street', EX: 'Essex Street', TS: 'Secaucus Junction (Pascack Valley level)', SE: 'Secaucus Junction (upper level)', NY: 'New York Penn' },
  },
  title: 'Train times', departures: 'DEPARTURES', sample: 'Sample timetable', availability: 'Preview only · Current rail departures and live predictions are not connected.',
  notice: 'Examples only · No current train data', checklist: 'Trip checklist', help: 'Tickets & travel help', departure: 'Departs', arrival: 'Arrives', stationTime: 'Station time', via: 'Via Secaucus', duration: (minutes: number) => `${minutes} min · 1 transfer`,
  trainFrom: (train: string, station: string) => `PVL ${train} from ${station}`,
  day: 'Timetable examples', weekday: 'Weekday', weekend: 'Saturday / Sunday', steps: 'See transfer steps',
  summary: (minutes: number, train: string) => `${minutes} min · 1 transfer · PVL ${train}`,
  board: (station: string, time: string) => `${time} · Board at ${station}`,
  outBoard: (train: string) => `Take Pascack Valley train ${train} toward Hoboken. Get off at Secaucus Junction to change trains.`,
  returnBoard: 'Take a train that stops at Secaucus Junction. Check the departure board and confirm the stop before boarding; not every train stops there.',
  transfer: 'Change at Secaucus Junction',
  connection: (at: string, departs: string, gap: number) => `Timetable stop time ${at}; connecting train leaves ${departs}. ${gap} min between the listed times.`,
  outTransfer: 'Follow signs for New York Penn Station. Check the board for the next train to New York Penn and its track. Keep your ticket ready for the fare gates.',
  returnTransfer: (train: string, station: string) => `Follow signs for the Pascack Valley Line. Find train ${train} toward Spring Valley and confirm it stops at ${station}. Keep your ticket ready for the fare gates.`,
  early: 'The PVL timetable marks this Secaucus call “L”: the train may leave early.',
  finish: (station: string, time: string) => `${time} · ${station}`,
  callTime: 'Listed station time; the PDF does not give a separate arrival time.', arrivalTime: 'Listed arrival at New York Penn.',
  source: 'Timetable source and transfer details',
  sourceText: 'Selected examples from the supplied NJ Transit Pascack Valley timetable, PV-combined.pdf, dated August 30, 2026. This is not the complete timetable. Temporary service changes can replace these times. Check NJ Transit’s trip planner for your travel date.',
  transferNote: 'The gap between printed times is not a guaranteed connection or a recommended walking allowance. The PVL Secaucus time is a scheduled station call, not a measured arrival. Current schedules and your transfer buffer are needed before Dale! can compare trains with live buses.',
};
export const railEs: typeof railEn = {
  live: {
    badge: 'EN VIVO · NJ TRANSIT', board: (station) => `${station} · Salidas`, time: 'Hora', train: 'Tren', to: 'Hacia', track: 'Vía',
    trainNo: (id) => `Tren ${id}`, trackNo: (track) => `Vía ${track}`, noTrack: 'Vía sin anunciar',
    status: railStatusEs,
    late: (min) => `${min} min de retraso`, age: (min) => min < 1 ? 'Actualizado hace menos de un minuto' : `Actualizado hace ${spanEs(min)}`,
    stale: (min) => `Sin actualizar desde hace ${spanEs(min)}. Estas horas pueden no estar al día.`,
    empty: 'NJ Transit no indica salidas aquí en este momento.', emptyIn: 'NJ Transit no muestra trenes hacia Nueva York aquí en este momento.', unavailableOne: (station) => `${station}: horarios en vivo no disponibles ahora.`, unavailable: 'Horarios de tren en vivo no disponibles ahora.',
    sample: 'Horario de ejemplo (ejemplos, no es el servicio actual)',
    source: 'Las horas, vías y estados vienen de NJ Transit RailData, consultado más o menos cada minuto. Pueden ir con retraso respecto a los tableros de NJ Transit; ninguna conexión está garantizada. Revisa el tablero de la estación antes de subir.',
    percentFull: (percent) => `${percent}% lleno`, counted: (min) => min < 1 ? 'conteo de NJ Transit, hace menos de un minuto' : `conteo de NJ Transit, hace ${spanEs(min)}`,
    carsKey: 'Porcentaje lleno, de adelante hacia atrás',
    carsLabel: (cars) => `Del primero al último: ${cars.map((percent, i) => `vagón ${i + 1}, ${percent}% lleno`).join('; ')}`,
    stations: { AS: 'Anderson Street', EX: 'Essex Street', TS: 'Secaucus Junction (nivel de Pascack Valley)', SE: 'Secaucus Junction (nivel superior)', NY: 'New York Penn' },
  },
  title: 'Horarios de tren', departures: 'SALIDAS', sample: 'Horario de ejemplo', availability: 'Solo vista previa · No hay conexión a salidas actuales ni predicciones de trenes en vivo.',
  notice: 'Solo ejemplos · Sin datos actuales de trenes', checklist: 'Lista del viaje', help: 'Boletos y ayuda', departure: 'Sale', arrival: 'Llega', stationTime: 'Hora de parada', via: 'Vía Secaucus', duration: minutes => `${minutes} min · 1 transbordo`,
  trainFrom: (train, station) => `PVL ${train} desde ${station}`,
  day: 'Ejemplos de horario', weekday: 'Día laborable', weekend: 'Sábado / domingo', steps: 'Ver pasos del transbordo',
  summary: (minutes, train) => `${minutes} min · 1 transbordo · PVL ${train}`,
  board: (station, time) => `${time} · Sube en ${station}`,
  outBoard: train => `Toma el tren ${train} de Pascack Valley hacia Hoboken. Baja en Secaucus Junction para cambiar de tren.`,
  returnBoard: 'Toma un tren que pare en Secaucus Junction. Revisa el tablero y confirma la parada antes de subir; no todos los trenes paran allí.',
  transfer: 'Cambia de tren en Secaucus Junction',
  connection: (at, departs, gap) => `Hora de parada en el horario: ${at}; el tren de conexión sale a las ${departs.endsWith('.') ? departs : `${departs}.`} ${gap} min entre las horas indicadas.`,
  outTransfer: 'Sigue los letreros hacia New York Penn Station. Busca en el tablero el próximo tren a New York Penn y su vía. Ten tu boleto listo para las puertas de acceso.',
  returnTransfer: (train, station) => `Sigue los letreros de la línea Pascack Valley. Busca el tren ${train} hacia Spring Valley y confirma que pare en ${station}. Ten tu boleto listo para las puertas de acceso.`,
  early: 'El horario de PVL marca esta parada en Secaucus con “L”: el tren puede salir antes.',
  finish: (station, time) => `${time} · ${station}`,
  callTime: 'Hora indicada para la estación; el PDF no da una hora de llegada separada.', arrivalTime: 'Llegada indicada a New York Penn.',
  source: 'Fuente del horario y detalles del transbordo',
  sourceText: 'Ejemplos del horario de Pascack Valley de NJ Transit proporcionado, PV-combined.pdf, del 30 de agosto de 2026. No es el horario completo. Los cambios temporales pueden reemplazar estas horas. Consulta el planificador de NJ Transit para tu fecha de viaje.',
  transferNote: 'La diferencia entre horas impresas no garantiza la conexión ni recomienda un tiempo para caminar. La hora de PVL en Secaucus es una parada programada, no una llegada medida. Se necesitan horarios actuales y tu margen de transbordo antes de comparar trenes con autobuses en vivo.',
};
