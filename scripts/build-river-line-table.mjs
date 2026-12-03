#!/usr/bin/env node
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { addDays, localYmd, parseYmd, serviceTimeToInstant } from '../src/domain/time.ts';
import { filterCsvByColumn, parseCsv, parseGtfsTime } from './gtfs-lib.mjs';
import { downloadPublicGtfs, PUBLIC_FEEDS } from './archive-static-gtfs.mjs';

const source = PUBLIC_FEEDS.find(({ feed }) => feed === 'static-njt-public-rail-gtfs');
const EASTERN = 'America/New_York';
const HALF_HOUR = 30 * 60_000, MAX_CALENDAR_DAYS = 3700;
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const REQUIRED = ['routes.txt', 'trips.txt', 'stop_times.txt'];
const FILES = new Set([...REQUIRED, 'calendar.txt', 'calendar_dates.txt', 'frequencies.txt']);
const dateIsValid = date => /^\d{8}$/.test(date) && addDays(date, 0) === date;

export function buildRiverLineTable(files) {
  if (REQUIRED.some(name => !files[name])) throw new Error('missing rail GTFS tables');
  const routes = parseCsv(files['routes.txt']).filter(row => (row.route_id === '16' || row.route_short_name === '16')
    && /\briver\s*line\b/i.test(`${row.route_short_name} ${row.route_long_name}`));
  if (routes.length !== 1) throw new Error('could not identify River Line route 16 by name');
  const trips = new Map(parseCsv(files['trips.txt']).filter(row => row.route_id === routes[0].route_id)
    .map(row => [row.trip_id, { service: row.service_id }]));
  if (!trips.size) throw new Error('no River Line trips');
  if (parseCsv(files['frequencies.txt'] ?? '').some(row => trips.has(row.trip_id))) throw new Error('River Line uses frequency-based trips');

  // Use terminal departure and arrival. Intermediate stops, including untimed ones, do not change the span.
  for (const row of parseCsv(filterCsvByColumn(files['stop_times.txt'], 'trip_id', trips))) {
    const trip = trips.get(row.trip_id), seq = Number(row.stop_sequence);
    if (!row.stop_sequence || !Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid River Line stop sequence');
    if (!trip.first || seq < trip.first.seq) trip.first = { seq, time: parseGtfsTime(row.departure_time || row.arrival_time) };
    if (!trip.last || seq > trip.last.seq) trip.last = { seq, time: parseGtfsTime(row.arrival_time || row.departure_time) };
  }
  for (const trip of trips.values()) {
    if (!(trip.last?.time > trip.first?.time) || trip.last.time >= 7 * 86_400) throw new Error('River Line trip has invalid terminal times');
  }

  const calendars = parseCsv(files['calendar.txt'] ?? ''), exceptions = parseCsv(files['calendar_dates.txt'] ?? '');
  const dates = [...calendars.flatMap(row => [row.start_date, row.end_date]), ...exceptions.map(row => row.date)].sort();
  if (!dates.length || dates.some(date => !dateIsValid(date))) throw new Error('invalid rail GTFS calendar dates');
  const exceptionsByDate = new Map();
  for (const row of exceptions) {
    if (row.exception_type !== '1' && row.exception_type !== '2') throw new Error('invalid rail GTFS calendar exception');
    if (!exceptionsByDate.has(row.date)) exceptionsByDate.set(row.date, []);
    exceptionsByDate.get(row.date).push(row);
  }

  const table = {}, midnights = new Map();
  const midnight = date => {
    if (!midnights.has(date)) midnights.set(date, serviceTimeToInstant(date, 0, EASTERN, 'wall'));
    return midnights.get(date);
  };
  const bins = date => table[date] ??= Array((midnight(addDays(date, 1)) - midnight(date)) / HALF_HOUR).fill(0);
  for (let date = dates[0], days = 0; date <= dates.at(-1); date = addDays(date, 1)) {
    if (++days > MAX_CALENDAR_DAYS) throw new Error('rail GTFS calendar range too large');
    bins(date);
    const [year, month, day] = parseYmd(date);
    const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
    const active = new Set(calendars.filter(row => row[weekday] === '1' && row.start_date <= date && date <= row.end_date)
      .map(row => row.service_id));
    for (const { service_id, exception_type } of exceptionsByDate.get(date) ?? []) {
      if (exception_type === '1') active.add(service_id); else active.delete(service_id);
    }
    const gtfsStart = serviceTimeToInstant(date, 0, EASTERN);
    for (const trip of trips.values()) {
      if (!active.has(trip.service)) continue;
      const end = gtfsStart + trip.last.time * 1000, start = gtfsStart + trip.first.time * 1000;
      for (let at = Math.floor(start / HALF_HOUR) * HALF_HOUR; at < end; at += HALF_HOUR) {
        const localDate = localYmd(at, EASTERN);
        bins(localDate)[(at - midnight(localDate)) / HALF_HOUR]++;
      }
    }
  }
  if (!Object.values(table).some(row => row.some(Boolean))) throw new Error('no scheduled River Line service in feed');
  return table;
}

export async function generateRiverLineTable({ fetchImpl = fetch, out = fileURLToPath(new URL('../worker/generated/river-line-trips.ts', import.meta.url)) } = {}) {
  const bytes = await downloadPublicGtfs(source.url, source.max, fetchImpl);
  const temp = await mkdtemp(join(tmpdir(), 'dale-river-line-'));
  try {
    let expanded = 0;
    const picked = unzipSync(bytes, { filter: entry => {
      if (!FILES.has(entry.name.split('/').pop())) return false;
      expanded += entry.originalSize;
      if (expanded > source.max) throw new Error('expanded rail GTFS exceeds byte cap');
      return true;
    } });
    const files = {};
    for (const [entry, data] of Object.entries(picked)) {
      const name = entry.split('/').pop();
      if (name in files) throw new Error('duplicate rail GTFS table');
      const path = join(temp, name);
      await writeFile(path, data);
      files[name] = strFromU8(await readFile(path));
    }
    const table = buildRiverLineTable(files);
    const rows = Object.entries(table).map(([date, counts]) => `  '${date}': ${JSON.stringify(counts)},`);
    const content = [
      '// Generated by npm run build:river-line from NJ Transit public rail GTFS.',
      '// Each row counts trips overlapping successive half hours from Eastern midnight.',
      'export const riverLineTrips: Readonly<Record<string, readonly number[]>> = {', ...rows, '};', '',
    ].join('\n');
    const outputDir = await mkdtemp(join(dirname(out), '.river-line-'));
    try {
      const output = join(outputDir, 'table.ts');
      await writeFile(output, content);
      await rename(output, out);
    } finally { await rm(outputDir, { recursive: true, force: true }); }
    return Object.keys(table).length;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(`River Line table built for ${await generateRiverLineTable()} Eastern dates.`); }
  catch (error) {
    console.error(`River Line table build failed: ${error.message}`);
    process.exitCode = 1;
  }
}
