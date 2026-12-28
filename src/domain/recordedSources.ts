// Every government source the Worker records, and every kind of data saved from each (Jeff, Dec 3, 2026: "every data
// source ... and every single point of information that we receive"). Each item names the Worker feed keys behind it
// (worker/data-checks.ts FEED_RULES), so its light comes from the Worker's own check, never from a guess here.
// tests/unit/recordedSources.test.ts fails if a Worker feed is missing from this list.
import type { CollectionStats, FeedHealth } from './collectionStats';

export type Item = { en: string; es: string; feeds: string[] };
// bundle: the whole download the Worker checks for this source. sizes: hourly size keys (rawArchive.hoursUTC feeds) that
// belong only to this source; a source saved inside another's download has none and says where instead (sizeNote).
export type Source = { en: string; es: string; owner: [string, string]; bundle: string; sizes: string[]; sizeNote?: [string, string]; items: Item[] };
const i = (en: string, es: string, ...feeds: string[]): Item => ({ en, es, feeds });

export const RECORDED_SOURCES: Source[] = [
  { en: 'NJ Transit buses', es: 'Autobuses de NJ Transit', owner: ['Statewide, every route', 'Todo el estado, todas las rutas'], bundle: 'busdv-poll', sizes: ['getVehiclePositions', 'getTripUpdates', 'getAlerts', 'busdv-poll', 'busdv-getLocations', 'busdv-getBusRoutes'], sizeNote: ['Includes light rail GPS, saved in the same download', 'Incluye el GPS del tren ligero, guardado en la misma descarga'], items: [
    i('Bus GPS locations', 'Ubicación GPS de autobuses', 'getVehiclePositions'),
    i('Predicted arrival times', 'Horarios previstos de llegada', 'getTripUpdates'),
    i('Service alerts', 'Avisos de servicio', 'getAlerts'),
    i('Bus GPS, second system (DepartureVision)', 'GPS de autobuses, segundo sistema (DepartureVision)', 'busdv-poll/getVehicleLocations:BUS'),
    i('Port Authority departure board', 'Pantalla de salidas de Port Authority', 'busdv-poll/getBusDV'),
    i('Stops on each trip', 'Paradas de cada viaje', 'busdv-poll/getTripStops'),
    i('Bus stop list (daily)', 'Lista de paradas de autobuses (diaria)', 'busdv-getLocations:BUS'),
    i('Bus route list (daily)', 'Lista de rutas de autobuses (diaria)', 'busdv-getBusRoutes:BUS'),
    i('Bus advisories', 'Advertencias de autobuses', 'traffic-poll/njtBusAdvisories'),
    i('Customer notices', 'Avisos a clientes', 'traffic-poll/njtCustomerNotices'),
  ] },
  { en: 'NJ Transit trains', es: 'Trenes de NJ Transit', owner: ['Every rail line', 'Todas las líneas de tren'], bundle: 'raildata-poll', sizes: ['rail-getVehiclePositions', 'rail-getTripUpdates', 'rail-getAlerts', 'raildata-poll', 'raildata-getStationList', 'raildata-getStationSchedule'], items: [
    i('Train GPS locations', 'Ubicación GPS de trenes', 'rail-getVehiclePositions'),
    i('Predicted arrival times', 'Horarios previstos de llegada', 'rail-getTripUpdates'),
    i('Service alerts', 'Avisos de servicio', 'rail-getAlerts'),
    i('Train GPS, second system', 'GPS de trenes, segundo sistema', 'raildata-poll/getVehicleData'),
    i('Station departure boards', 'Pantallas de salidas en estaciones', 'raildata-poll/getTrainSchedule'),
    i('Station messages', 'Mensajes de estación', 'raildata-poll/getStationMSG'),
    i('Station list (daily)', 'Lista de estaciones (diaria)', 'raildata-getStationList'),
    i('Station schedules (daily)', 'Horarios de estaciones (diarios)', 'raildata-getStationSchedule'),
    i('Rail advisories', 'Advertencias de trenes', 'traffic-poll/njtRailAdvisories'),
  ] },
  { en: 'NJ Transit light rail', es: 'Tren ligero de NJ Transit', owner: ['Newark, Hudson-Bergen and River Line', 'Newark, Hudson-Bergen y River Line'], bundle: 'busdv-poll', sizes: [], sizeNote: ['Saved in the same download as NJ Transit buses', 'Se guarda en la misma descarga que los autobuses de NJ Transit'], items: [
    i('Newark Light Rail GPS', 'GPS del tren ligero de Newark', 'busdv-poll/getVehicleLocations:NLR'),
    i('Hudson-Bergen Light Rail GPS', 'GPS del tren ligero Hudson-Bergen', 'busdv-poll/getVehicleLocations:HBLR'),
    i('River Line GPS', 'GPS de River Line', 'busdv-poll/getVehicleLocations:RL'),
    i('Stop lists (daily)', 'Listas de paradas (diarias)', 'busdv-getLocations:NLR', 'busdv-getLocations:HBLR', 'busdv-getLocations:RL'),
    i('Route lists (daily)', 'Listas de rutas (diarias)', 'busdv-getBusRoutes:NLR', 'busdv-getBusRoutes:HBLR', 'busdv-getBusRoutes:RL'),
    i('Light rail advisories', 'Advertencias del tren ligero', 'traffic-poll/njtLightRailAdvisories'),
  ] },
  { en: 'Port Authority', es: 'Port Authority', owner: ['Tunnels, bridges, Bus Terminal and PATH', 'Túneles, puentes, Terminal de Autobuses y PATH'], bundle: 'traffic-poll', sizes: ['traffic-poll'], sizeNote: ['Includes 511NJ and NJ Transit advisories, saved in the same download', 'Incluye 511NJ y las advertencias de NJ Transit, guardados en la misma descarga'], items: [
    i('Tunnel and bridge crossing times', 'Tiempos de cruce de túneles y puentes', 'traffic-poll/crossingTimes'),
    i('Crossing alerts', 'Avisos de cruces', 'traffic-poll/crossingAlerts'),
    i('Crossing incidents', 'Incidentes en cruces', 'traffic-poll/crossingIncidents'),
    i('Bus Terminal incidents', 'Incidentes en la Terminal de Autobuses', 'traffic-poll/terminalIncidents'),
    i('PATH train arrivals', 'Llegadas de trenes PATH', 'traffic-poll/pathArrivals'),
    i('PATH alerts', 'Avisos de PATH', 'traffic-poll/pathAlerts'),
  ] },
  { en: '511NJ', es: '511NJ', owner: ['NJ Department of Transportation', 'Departamento de Transporte de NJ'], bundle: 'traffic-poll', sizes: [], sizeNote: ['Saved in the same download as Port Authority', 'Se guarda en la misma descarga que Port Authority'], items: [
    i('All road events in NJ', 'Todos los eventos viales en NJ', 'traffic-poll/incidents'),
    i('Accidents and incidents', 'Accidentes e incidentes', 'traffic-poll/activeIncidents'),
    i('Traffic jams', 'Congestión', 'traffic-poll/activeCongestion'),
    i('Construction', 'Obras', 'traffic-poll/activeConstruction'),
    i('Weather on the roads', 'Clima en las carreteras', 'traffic-poll/activeWeather'),
    i('Special events', 'Eventos especiales', 'traffic-poll/activeSpecialEvents'),
    i('Planned work and events', 'Trabajos y eventos planificados', 'traffic-poll/plannedEvents'),
  ] },
  { en: 'National Weather Service', es: 'Servicio Meteorológico Nacional', owner: ['NOAA', 'NOAA'], bundle: 'weather-poll', sizes: ['weather-poll'], items: [
    i('NJ and NY weather alerts', 'Alertas del clima de NJ y NY', 'weather-poll/alerts'),
    i('Airport weather stations', 'Estaciones meteorológicas de aeropuertos', 'weather-poll/observation'),
    i('Hourly forecasts', 'Pronóstico por hora', 'weather-poll/forecastHourly'),
    i('Detailed forecast grids', 'Cuadrículas de pronóstico detallado', 'weather-poll/gridData'),
  ] },
];

/** The warnings worth showing. NJ Transit's second bus feed sends most buses several times over, but the copies are identical
 *  (26 saved answers opened, Dec 1 to 28, 2026) and Dale counts each bus once, so nothing is wrong or missing. */
export const shownFlags = (flags: readonly string[]) => flags.filter(flag => flag !== 'busdv-repeats');

/** The Worker's warnings about what the feeds say (worker/data-checks.ts flags), in plain words. Unknown flags show their code. */
export function flagWords(flag: string): [string, string] {
  if (flag === 'bus-feeds-disagree') return ['The two bus GPS systems disagree on how many buses are out', 'Los dos sistemas GPS no coinciden en cuántos autobuses circulan'];
  if (flag === 'river-line-low') return ['NJ Transit is sending GPS for fewer River Line trains than it has scheduled', 'NJ Transit envía el GPS de menos trenes de River Line que los programados'];
  const same = /^lightrail-same-as-bus:(.+)$/.exec(flag);
  if (same) return [`${same[1]} light rail GPS is a copy of the bus answer`, `El GPS del tren ligero ${same[1]} es una copia de la respuesta de autobuses`];
  return [flag, flag];
}

export type Light = 'ok' | 'problem' | 'unknown';
/** Green only when the Worker checked every feed of the item and each is ok; red when any is not; grey when unchecked. */
export function itemLight(feeds: string[], checks: Record<string, FeedHealth>): { light: Light; worst?: FeedHealth } {
  const seen = feeds.map(f => checks[f]).filter((h): h is FeedHealth => h !== undefined);
  const bad = seen.find(h => h !== 'ok');
  if (bad) return { light: 'problem', worst: bad };
  return { light: seen.length === feeds.length && seen.length > 0 ? 'ok' : 'unknown' };
}

/** Newest records summed over the item's feeds, with the oldest save time among them; null if any feed has no count. */
export function itemRecords(feeds: string[], records: CollectionStats['records']): { records: number; at: number } | null {
  const rs = feeds.map(f => records[f]);
  if (rs.some(r => !r)) return null;
  return { records: rs.reduce((t, r) => t + r!.records, 0), at: Math.min(...rs.map(r => r!.at)) };
}

export const HEALTH_WORDS: Record<FeedHealth, [string, string]> = {
  ok: ['Receiving', 'Recibiendo'],
  empty: ['Answering, but empty', 'Responde, pero vacío'],
  unreadable: ["Answer can't be read", 'No se puede leer la respuesta'],
  unchanged: ['Same answer for too long', 'La misma respuesta por mucho tiempo'],
  'no-answer': ['Not answering', 'No responde'],
  other: ['Not working', 'No funciona'],
};
