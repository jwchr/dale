import { driveFrom, parseRoads, type Drive, type RoadPoint } from '../domain/roads';
import { parseRailSchedule, type RailSchedule } from '../domain/railSchedule';

let timetable: Promise<RailSchedule | undefined> | undefined;

/** One request per page, only when a screen needs trains; a failed load is tried again next time. */
export function loadRailSchedule() {
  return timetable ??= fetch(`${import.meta.env.BASE_URL}data/rail.json`)
    .then(async response => response.ok ? parseRailSchedule(await response.json()) : undefined)
    .catch(() => undefined)
    .then(schedule => { if (!schedule) timetable = undefined; return schedule; });
}

/** Driving time from each station to the rider's stop, worked out on the phone from Dale's own road map. */
export async function stationDrives(stations: readonly RoadPoint[], home: RoadPoint): Promise<(Drive | undefined)[]> {
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}data/roads.dat`);
    if (!response.ok || !response.body) return [];
    const graph = parseRoads(await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return stations.map(station => driveFrom(graph, station, [home])[0]);
  } catch {
    return [];
  }
}
