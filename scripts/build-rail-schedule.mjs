#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { strFromU8, unzipSync } from 'fflate';
import { addDays, localYmd, validServiceDate } from '../src/domain/time.ts';
import { placeNameCase } from '../src/domain/stopNameCase.ts';
import {
  MAX_RAIL_MINUTE, NO_RAIL_DROP_OFF, NO_RAIL_PICKUP, parseRailSchedule, RAIL_SCHEDULE_VERSION, RAIL_TIME_ZONE, SECAUCUS_NAME,
} from '../src/domain/railSchedule.ts';
import { filterCsvByColumn, parseCsv, parseGtfsTime } from './gtfs-lib.mjs';

const SOURCE = { name: 'NJ Transit rail GTFS (rail_data.zip)', url: 'https://www.njtransit.com/rail_data.zip' };
const HOME_LINES = ['PASC', 'MNBN', 'MNBNP'];
const UPPER = 'SECAUCUS UPPER LEVEL', LOWER = 'SECAUCUS LOWER LEVEL';
const PENN = 'NEW YORK PENN STATION', HOBOKEN = 'HOBOKEN';
const MAX_BYTES = 400_000;
const MAX_ZIP_TABLE_BYTES = 64 * 1024 * 1024;
const SCHEMA = {
  'calendar_dates.txt': ['service_id', 'date', 'exception_type'],
  'routes.txt': ['route_id', 'route_type', 'route_short_name'],
  'stops.txt': ['stop_id', 'stop_name', 'stop_lat', 'stop_lon'],
  'stop_times.txt': ['trip_id', 'stop_sequence', 'stop_id', 'arrival_time', 'departure_time', 'pickup_type', 'drop_off_type'],
  'trips.txt': ['trip_id', 'route_id', 'service_id', 'block_id', 'trip_headsign'],
};
const TABLE_NAMES = new Set([...Object.keys(SCHEMA), 'calendar.txt', 'frequencies.txt']);
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function readRailZip(bytes) {
  let expanded = 0;
  const names = new Set();
  const zip = unzipSync(bytes, { filter: entry => {
    const name = entry.name.split('/').at(-1);
    if (!TABLE_NAMES.has(name)) return false;
    if (names.has(name)) throw new Error(`duplicate ${name} in rail ZIP`);
    names.add(name);
    expanded += entry.originalSize;
    if (expanded > MAX_ZIP_TABLE_BYTES) throw new Error('rail ZIP tables exceed 64 MiB uncompressed');
    return true;
  } });
  return Object.fromEntries(Object.entries(zip).map(([path, data]) => [path.split('/').at(-1), strFromU8(data)]));
}

function checkColumns(files) {
  if (files['calendar.txt'] !== undefined) throw new Error('calendar.txt is unsupported for this rail timetable. Use calendar_dates.txt only.');
  for (const [name, required] of Object.entries(SCHEMA)) {
    if (typeof files[name] !== 'string') throw new Error(`missing ${name}`);
    const columns = files[name].split(/\r?\n/, 1)[0].split(',').map(column => column.trim().replace(/^"|"$/g, ''));
    for (const column of required) {
      if (!columns.includes(column)) throw new Error(`${name} is missing column ${column}`);
      if (columns.indexOf(column) !== columns.lastIndexOf(column)) throw new Error(`${name} repeats column ${column}`);
    }
  }
}

function uniqueBy(rows, field, file) {
  const byId = new Map();
  for (const row of rows) {
    const id = row[field];
    if (!id || byId.has(id)) throw new Error(`${file} has a blank or duplicate ${field}`);
    byId.set(id, row);
  }
  return byId;
}

function serviceDates(rows) {
  const additions = new Map(), removals = new Map();
  for (const { service_id: id, date, exception_type: type } of rows) {
    if (!id || !validServiceDate(date)) throw new Error('invalid service ID or date in calendar_dates.txt');
    if (type !== '1' && type !== '2') throw new Error(`unknown calendar exception type ${type} in calendar_dates.txt`);
    const byService = type === '1' ? additions : removals;
    const dates = byService.get(id) ?? new Set();
    dates.add(date);
    byService.set(id, dates);
  }
  return new Map([...additions].map(([id, added]) => [
    id, [...added].filter(date => !removals.get(id)?.has(date)).sort(),
  ]));
}

function callMinutes(time, trip) {
  if (!/^\d+:[0-5]\d:00$/.test(time)) throw new Error(`trip ${trip} times must be supplied in whole minutes`);
  const minutes = parseGtfsTime(time) / 60;
  if (minutes > MAX_RAIL_MINUTE) throw new Error(`trip ${trip} has a time at or past 48:00`);
  return minutes;
}

function flag(type, bit, field) {
  if (type !== '0' && type !== '1') throw new Error(`unsupported ${field} in stop_times.txt: expected 0 or 1`);
  return type === '1' ? bit : 0;
}

function readCalls(text, trips, stops) {
  const byTrip = new Map();
  for (const row of parseCsv(filterCsvByColumn(text, 'trip_id', trips))) {
    const { trip_id: id, stop_id: stop, stop_sequence: sequence } = row;
    const seq = Number(sequence);
    if (!/^\d+$/.test(sequence) || !Number.isSafeInteger(seq)) throw new Error(`invalid stop sequence for trip ${id}`);
    if (!stops.has(stop)) throw new Error(`trip ${id} uses an unknown stop ID`);
    const arrival = callMinutes(row.arrival_time, id);
    const departure = callMinutes(row.departure_time, id);
    const flags = flag(row.pickup_type, NO_RAIL_PICKUP, 'pickup_type') | flag(row.drop_off_type, NO_RAIL_DROP_OFF, 'drop_off_type');
    const list = byTrip.get(id) ?? [];
    list.push({ stop, seq, arrival, departure, flags });
    byTrip.set(id, list);
  }
  for (const id of trips.keys()) {
    const list = byTrip.get(id);
    if (!list || list.length < 2) throw new Error(`trip ${id} has fewer than two calls in stop_times.txt`);
    list.sort((a, b) => a.seq - b.seq);
    let lastSeq = -1, lastDeparture = 0;
    for (const { seq, arrival, departure } of list) {
      if (seq === lastSeq) throw new Error(`trip ${id} repeats a stop sequence`);
      if (arrival < lastDeparture || departure < arrival) throw new Error(`trip ${id} times go backward`);
      lastSeq = seq;
      lastDeparture = departure;
    }
  }
  return byTrip;
}

function stationTable(stops, included) {
  const byName = new Map();
  for (const id of included) {
    const stop = stops.get(id);
    const { stop_name: original, stop_lat: lat, stop_lon: lon } = stop;
    if (!original || !lat || !lon || !(Math.abs(Number(lat)) <= 90) || !(Math.abs(Number(lon)) <= 180)) {
      throw new Error(`stop ${id} has a missing name or invalid coordinates`);
    }
    const secaucus = original === UPPER || original === LOWER;
    const name = secaucus ? SECAUCUS_NAME : original === 'HOHOKUS' ? 'Ho-Ho-Kus' : placeNameCase(original);
    const existing = byName.get(name);
    if (existing && !secaucus) throw new Error(`more than one rail station named ${name}`);
    const stopIds = existing?.stopIds ?? [];
    stopIds.push(id);
    // Use the upper level coordinates for the joined station, regardless of input order.
    if (!existing || original === UPPER) byName.set(name, { name, lat: Number(lat), lon: Number(lon), stopIds });
  }
  const stations = [...byName.values()].sort((a, b) => compareText(a.name, b.name));
  const byStop = new Map(stations.flatMap((station, index) => station.stopIds.sort().map(id => [id, index])));
  return { stations, byStop };
}

export const encodeRailSchedule = schedule => `${JSON.stringify(schedule)}\n`;

export function buildRailSchedule(files) {
  checkColumns(files);
  const routes = uniqueBy(parseCsv(files['routes.txt']), 'route_id', 'routes.txt');
  const lineFor = id => routes.get(id).route_short_name;
  const railRoutes = new Set([...routes.values()].filter(row => row.route_type === '2').map(row => row.route_id));
  for (const line of HOME_LINES) {
    if (![...railRoutes].some(id => lineFor(id) === line)) throw new Error(`commuter rail line ${line} not found in routes.txt`);
  }
  const stops = uniqueBy(parseCsv(files['stops.txt']), 'stop_id', 'stops.txt');
  const included = new Set();
  for (const name of [PENN, UPPER, LOWER, HOBOKEN]) {
    const matching = [...stops.values()].filter(stop => stop.stop_name === name);
    if (matching.length !== 1) throw new Error(`expected one station named ${name} in stops.txt, found ${matching.length}`);
    included.add(matching[0].stop_id);
  }

  const trips = uniqueBy(parseCsv(files['trips.txt']), 'trip_id', 'trips.txt');
  for (const [id, trip] of trips) {
    if (!routes.has(trip.route_id)) throw new Error(`trip ${id} uses an unknown route ID`);
    if (!railRoutes.has(trip.route_id)) {
      trips.delete(id);
      continue;
    }
    if (!trip.block_id || !trip.trip_headsign) throw new Error(`trip ${id} is missing its train number or headsign`);
  }
  const commuterServices = new Set([...trips.values()].map(trip => trip.service_id));
  const dates = serviceDates(parseCsv(files['calendar_dates.txt']));
  for (const id of commuterServices) {
    if (!dates.get(id)?.length) throw new Error(`service ${id || '(blank)'} has no dates`);
  }
  if (parseCsv(files['frequencies.txt'] ?? '').some(row => trips.has(row.trip_id))) throw new Error('frequency-based commuter rail trips are unsupported');
  const calls = readCalls(files['stop_times.txt'], trips, stops);
  for (const trip of trips.values()) {
    if (HOME_LINES.includes(lineFor(trip.route_id))) {
      for (const call of calls.get(trip.trip_id)) included.add(call.stop);
    }
  }
  const { stations, byStop } = stationTable(stops, included);

  const retained = [];
  for (const id of [...trips.keys()].sort()) {
    const trip = trips.get(id);
    const stationCalls = calls.get(id).filter(call => byStop.has(call.stop))
      .map(({ stop, arrival, departure, flags }) => [byStop.get(stop), arrival, departure, flags]);
    if (new Set(stationCalls.map(call => call[0])).size >= 2) retained.push({ trip, stationCalls });
  }
  const presentLines = new Set(retained.map(({ trip }) => lineFor(trip.route_id)));
  for (const line of HOME_LINES) {
    if (!presentLines.has(line)) throw new Error(`commuter rail line ${line} has no trips with two included calls`);
  }

  const serviceIds = [...new Set(retained.map(({ trip }) => trip.service_id))].sort();
  const byService = new Map(serviceIds.map((id, index) => [id, index]));
  // The timetable covers only days on which a listed train runs: not light rail's days, nor a day taken back.
  const covered = serviceIds.flatMap(id => dates.get(id)).sort();
  const hash = createHash('sha256');
  for (const name of Object.keys(SCHEMA).sort()) {
    const contents = files[name];
    hash.update(`${name}: ${Buffer.byteLength(contents)}\n`).update(contents);
  }
  const schedule = {
    version: RAIL_SCHEDULE_VERSION, source: SOURCE, feedStart: covered[0], feedEnd: covered.at(-1), sha256: hash.digest('hex'), stations,
    services: serviceIds.map(id => ({ id, dates: dates.get(id) })),
    trips: retained.map(({ trip, stationCalls }) => ({
      line: lineFor(trip.route_id), trainNumber: trip.block_id, headsign: placeNameCase(trip.trip_headsign),
      service: byService.get(trip.service_id), calls: stationCalls,
    })),
  };
  if (Buffer.byteLength(encodeRailSchedule(schedule)) > MAX_BYTES) throw new Error('rail timetable exceeds 400 KB');
  return parseRailSchedule(schedule);
}

export function dailyTrains(schedule, date) {
  if (date < schedule.feedStart || date > schedule.feedEnd) return null;
  const active = new Set(schedule.services.flatMap(({ dates }, i) => dates.includes(date) ? [i] : []));
  // Compare the actual day's timetable even if GTFS renumbers an internal service or station index.
  return schedule.trips.filter(trip => active.has(trip.service)).map(({ line, trainNumber, headsign, calls }) =>
    JSON.stringify([line, trainNumber, headsign, calls.map(([station, ...times]) => {
      const { name, lat, lon, stopIds } = schedule.stations[station];
      return [name, lat, lon, stopIds, ...times];
    })])).sort();
}

export function changedRailDates(old, next, from) {
  const changes = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(from, i);
    if (JSON.stringify(dailyTrains(old, date)) !== JSON.stringify(dailyTrains(next, date))) changes.push(date);
  }
  return changes;
}

/** Writes beside the old file and swaps it in, so a failed write never leaves half a timetable. */
export function writeRailSchedule(out, schedule) {
  const json = encodeRailSchedule(schedule);
  mkdirSync(dirname(out), { recursive: true });
  const dir = mkdtempSync(join(dirname(out), '.rail-schedule-'));
  try {
    const temp = join(dir, 'rail.json');
    writeFileSync(temp, json);
    renameSync(temp, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return json;
}

function main() {
  const { values: { zip, out, check } } = parseArgs({ options: { zip: { type: 'string' }, out: { type: 'string' }, check: { type: 'boolean' } } });
  if (!zip || !out || resolve(zip) === resolve(out)) {
    throw new Error('Usage: node scripts/build-rail-schedule.mjs --zip <file> --out <different file> [--check]');
  }
  const schedule = buildRailSchedule(readRailZip(readFileSync(zip)));
  if (check) {
    const previous = parseRailSchedule(JSON.parse(readFileSync(out, 'utf8')));
    const changes = changedRailDates(previous, schedule, localYmd(Date.now(), RAIL_TIME_ZONE));
    for (const date of changes) console.log(`Rail timetable differs on ${date}.`);
    if (changes.length) process.exitCode = 1;
    return;
  }

  const json = writeRailSchedule(out, schedule);
  console.log(`Rail timetable: ${Buffer.byteLength(json)} bytes raw, ${gzipSync(json).length} bytes gzipped.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch (error) {
    console.error(`Rail timetable build failed: ${error.message}`);
    process.exitCode = 1;
  }
}
