#!/usr/bin/env node
// Keeps the published train timetable the same as NJ Transit's, with nobody having to rebuild it by hand.
//   node scripts/refresh-rail-schedule.mjs --out public/data/rail.json   before each site build (.github/workflows/ci.yml)
//   node scripts/refresh-rail-schedule.mjs --check                       four times a day (.github/workflows/train-timetable.yml)
// A file that cannot be read, leaves out a day it is needed for or lost most of its trains is never published: riders keep the last good one.
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseRailSchedule, RAIL_TIME_ZONE } from '../src/domain/railSchedule.ts';
import { addDays, localYmd } from '../src/domain/time.ts';
import { buildRailSchedule, dailyTrains, readRailZip, writeRailSchedule } from './build-rail-schedule.mjs';

const ZIP = 'https://www.njtransit.com/rail_data.zip', LIVE = 'https://jwchr.github.io/dale/data/rail.json';
const SAVED = new URL('../public/data/rail.json', import.meta.url);
const covers = (schedule, day) => schedule.feedStart <= day && schedule.feedEnd >= day;

/** Why this new timetable must not replace the old one, or undefined when it may. */
export function railRefusal(next, old, now) {
  const today = localYmd(now, RAIL_TIME_ZONE);
  // Last night's trains run until about 3 AM on the day before's timetable.
  const first = localYmd(now - 4 * 3_600_000, RAIL_TIME_ZONE), last = addDays(today, 6);
  const runs = `it runs from ${next.feedStart} to ${next.feedEnd}, which leaves out`;
  if (!covers(next, today)) return `${runs} today`;
  if (!covers(old, today)) return undefined;
  let before = 0, after = 0;
  for (let day = first; day <= last; day = addDays(day, 1)) {
    const was = dailyTrains(old, day), will = dailyTrains(next, day);
    if (!was) continue;
    if (!will) return `${runs} ${day}`;
    before += was.length;
    after += will.length;
  }
  return after * 2 < before ? `it lists ${after} trains for the coming week where the last one had ${before}` : undefined;
}

/** NJ Transit's timetable when it is good, else the one riders have, else the one saved in the repository. */
export function pickRailSchedule({ next, live, saved }, now) {
  const today = localYmd(now, RAIL_TIME_ZONE);
  // The saved copy is only as new as the last time somebody committed it, so the published one goes first.
  const last = live && (covers(live, today) || !covers(saved, today)) ? live : saved;
  const refusal = next instanceof Error ? next.message : railRefusal(next, last, now);
  return refusal ? { schedule: last, refusal } : { schedule: next };
}

const download = async url => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(`the download answered ${response.status}`);
  return response;
};
const orError = error => error instanceof Error ? error : new Error(String(error));

async function main() {
  const { values: { out, check } } = parseArgs({ options: { out: { type: 'string' }, check: { type: 'boolean' } } });
  if (!out === !check) throw new Error('Usage: node scripts/refresh-rail-schedule.mjs --out <file> | --check');
  const [next, live] = await Promise.all([
    download(ZIP).then(async response => buildRailSchedule(readRailZip(new Uint8Array(await response.arrayBuffer())))).catch(orError),
    download(LIVE).then(async response => parseRailSchedule(await response.json())).catch(orError),
  ]);
  const { schedule, refusal } = pickRailSchedule({
    next, live: live instanceof Error ? undefined : live, saved: parseRailSchedule(JSON.parse(readFileSync(SAVED, 'utf8'))),
  }, Date.now());
  if (live instanceof Error) console.log(`::warning::The published train timetable could not be read: ${live.message}.`);
  if (refusal) console.log(`::${check ? 'error' : 'warning'}::NJ Transit's train timetable was not used: ${refusal}. Riders keep the last good one.`);
  if (out) {
    writeRailSchedule(out, schedule);
    console.log(`Train timetable ${schedule.feedStart} to ${schedule.feedEnd}, ${schedule.trips.length} trains.`);
    return;
  }
  const changed = live instanceof Error || live.sha256 !== schedule.sha256;
  console.log(changed ? 'Riders have an older train timetable; the site needs publishing.' : 'Riders have the current train timetable.');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  if (refusal) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => { console.error(`Train timetable refresh failed: ${error.message}`); process.exitCode = 1; });
}
