// Compares what Dale says today with NJ Transit's own published tables and live feeds (Jeff, Dec 25, 2026: "check that
// you can't keep making all these mistakes"). Reads Dale's public endpoints and site, and NJ Transit's public train timetable file,
// and asks NJ Transit's live feeds for nothing.
// Saves nothing, and prints only counts, lines and dates; never the server's address, a trip, a vehicle or a position.
import { entryScript } from '../../src/data/appUpdate';
import { unpackSchedule } from '../../src/domain/packedSchedule';
import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { buildRailSchedule, changedRailDates, readRailZip } from '../../scripts/build-rail-schedule.mjs';
// @ts-expect-error plain ESM script without type declarations
import { github, lookProblems, WORKFLOW } from '../../scripts/nightly-timetable.mjs';
import { parseLiveGates } from '../../src/data/liveGates';
import { confidenceKeyFor, confidenceQueryString } from '../../src/domain/arrivalConfidence';
import { corridorLine, CORRIDOR_LINES } from '../../src/domain/corridor';
import { parseDataset } from '../../src/domain/dataset';
import { byId } from '../../src/domain/datasetIndex';
import { withHolidayCorrections } from '../../src/domain/holidayCorrections';
import { isNjtHoliday } from '../../src/domain/holidays';
import { parseRailSchedule } from '../../src/domain/railSchedule';
import { isRoadAhead, ROAD_AHEAD_PATH, type RoadAheadAnswer } from '../../src/domain/roadAhead';
import { departuresOn } from '../../src/domain/schedule';
import { addDays, localYmd, weekdayType } from '../../src/domain/time';
import type { Dataset, Departure } from '../../src/domain/types';
import { agencyGaps, catchingUp, covers, dayTypeProblems, emptyAnswerProblems, garageLeftBehind, hiddenBusProblems, historyProblems, holidayTableProblems, limitProblems, lostGateProblems, missingTables, stuckJobProblems, terminalProblems, timetableRoom, tooEarlyProblems, type HistoryAnswer, type JobHealth, type LimitHealth } from './audit';
import { HOLIDAY_TABLES, KNOWN_DAY_TYPES } from './holidayTables';

const api = process.env.DALE_WORKER_URL?.replace(/\/$/, '');
async function get(path: string): Promise<unknown> {
  if (!api) throw new Error('Set DALE_WORKER_URL (the repository variable) to run this check.');
  for (let attempt = 1; ; attempt++) {
    // The error of a failed request can name the server's address, so it is replaced, not passed on.
    const response = await fetch(api + path, { signal: AbortSignal.timeout(45_000), redirect: 'error' }).catch(() => undefined);
    if (response?.ok) return response.json();
    if (attempt === 3) throw new Error(`Dale's server did not answer ${path.split('?')[0]} (${response?.status ?? 'no connection'}).`);
    await wait(5);
  }
}
const say = (line: string) => void process.stdout.write(line + '\n');
const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

let ds: Dataset;
const today = localYmd(Date.now(), 'America/New_York');
let timetableBytes = 0;
beforeAll(async () => {
  const served = await get('/v1/schedule');
  timetableBytes = Buffer.byteLength(JSON.stringify(served));
  ds = withHolidayCorrections(parseDataset(served));
});

it('sends phones the small schedule with every trip in it', async () => {
  const full = await get('/v1/schedule'), { raw } = unpackSchedule(await get('/v2/schedule'));
  // One comparison of the text: a failure must not print the whole timetable.
  expect(JSON.stringify(raw) === JSON.stringify(full)).toBe(true);
});

it('has a schedule that reaches the next week', () => {
  expect([today, addDays(today, 7)].filter((d) => !covers(ds, d))).toEqual([]);
});

it('has NJ Transit\'s table for every holiday in the next week', () => {
  expect(missingTables(HOLIDAY_TABLES, today)).toEqual([]);
});

it('runs the service NJ Transit\'s tables list on each holiday', () => {
  const dates = Object.keys(HOLIDAY_TABLES).filter((d) => d >= today && covers(ds, d));
  expect(dates.flatMap((d) => holidayTableProblems(ds, d, HOLIDAY_TABLES[d]!))).toEqual([]);
});

it('leaves no garage on its usual timetable when the others change', () => {
  expect(garageLeftBehind(ds, today, 28, HOLIDAY_TABLES)).toEqual([]);
});

it('files every bus under the right kind of day', () => {
  expect(dayTypeProblems(ds, today, 28, HOLIDAY_TABLES, KNOWN_DAY_TYPES)).toEqual([]);
});

it('has a history for buses on lines it has counted long enough', async () => {
  const answers: HistoryAnswer[] = [], tally = new Map<string, [ready: number, all: number]>();
  for (const type of ['weekday', 'saturday', 'sunday'] as const) {
    const date = Array.from({ length: 21 }, (_, i) => addDays(today, i + 1)).find((d) => !isNjtHoliday(d) && weekdayType(d) === type && covers(ds, d));
    if (!date) continue;
    const queries = sample(date);
    for (let i = 0; i < queries.length; i += 6) answers.push(...await Promise.all(queries.slice(i, i + 6).map(async ({ line, query }) => {
      const { state } = await get('/v1/arrival-confidence?' + query) as { state?: unknown };
      if (state !== 'ready' && state !== 'insufficient') throw new Error(`Dale's history answer for a ${line} bus was not understood.`);
      return { line, dayType: type, ready: state === 'ready' };
    })));
  }
  for (const a of answers) { const [r, n] = tally.get(a.dayType) ?? [0, 0]; tally.set(a.dayType, [r + Number(a.ready), n + 1]); }
  say('Buses with a history: ' + [...tally].map(([type, [r, n]]) => `${type} ${r} of ${n}`).join(', '));
  expect(answers.length).toBeGreaterThan(0);
  expect(historyProblems(answers, today)).toEqual([]);
});

it('lists no bus as gone long before its trip could have got there', async () => {
  const queries = [...new Map(sample(today).map(({ line, query }) => {
    const q = new URLSearchParams(query);
    return [new URLSearchParams({ route: q.get('route')!, stop: q.get('stop')!, direction: q.get('dir')! }).toString(), line] as const;
  }))];
  const answers: { line: string; items: Parameters<typeof tooEarlyProblems>[0][number]['items'] }[] = [];
  for (let i = 0; i < queries.length; i += 6) answers.push(...await Promise.all(queries.slice(i, i + 6).map(async ([query, line]) => {
    const { items } = await get('/v1/earlier-buses?' + query) as { items?: (typeof answers)[number]['items'] };
    if (!Array.isArray(items)) throw new Error(`Dale's earlier-buses answer for the ${line} was not understood.`);
    return { line, items };
  })));
  const listed = answers.reduce((n, a) => n + a.items.length, 0);
  say(`Earlier buses: ${listed} listed at ${answers.length} stops.`);
  expect([...tooEarlyProblems(answers), ...emptyAnswerProblems(ds, Date.now(), { earlier: listed })]).toEqual([]);
});

it('shows the buses NJ Transit has on the road', async () => {
  let problems: string[] = [];
  // Two looks a minute apart: one late feed is not a mistake in Dale.
  for (const look of [1, 2]) {
    if (look === 2) await wait(60);
    const fleet = await get('/v1/fleet') as { vehicles: { kind: string; route: string }[] };
    const shown = await get('/v1/buses') as { buses: { route: string }[] };
    const buses = fleet.vehicles.filter((v) => v.kind === 'bus' && corridorLine(v.route)).map((v) => v.route);
    problems = [...hiddenBusProblems(buses, shown.buses.map((b) => b.route)), ...emptyAnswerProblems(ds, Date.now(), { fleet: buses.length, shown: shown.buses.length })];
    say(`Look ${look}: NJ Transit's all-bus feed has ${buses.length} buses on Dale's lines, Dale shows ${shown.buses.length}.`);
    if (!problems.length) break;
  }
  expect(problems).toEqual([]);
});

it('shows every gate NJ Transit has posted', async () => {
  const answer = await get('/v1/gates') as { available?: boolean; postings?: { tripInstanceId: string }[] };
  const posted = (answer.postings ?? []).map((p) => p.tripInstanceId);
  // The reader's own error says what it refused, never which bus.
  const read = parseLiveGates(answer, ds, 0, 0).postings.map((p) => p.tripInstanceId);
  say(`Gates: NJ Transit has ${posted.length} posted, Dale shows ${read.length}.`);
  expect(lostGateProblems(ds, posted, read)).toEqual([]);
});

// On Dec 27, 2026 a web address set up for something else took over Dale's pages, and the server refused the page riders
// landed on, so the app said "Couldn't load the schedule" while every other check here passed.
// The second is Dale's own address (D147). Until the move it forwards to the first; from then on Dale's server shows the same files there.
it.each(['https://jwchr.github.io/dale/', 'http://dale.jeffchristman.com/'])('opens from %s at an address its own server answers', async (typed) => {
  const page = await fetch(typed, { signal: AbortSignal.timeout(45_000) });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('<title>Dale');
  const { origin, protocol } = new URL(page.url);
  expect(protocol, 'Without https a phone blocks location and saved pages').toBe('https:');
  const answer = await fetch(`${api}/v1/schedule-version`, { headers: { origin }, signal: AbortSignal.timeout(45_000) })
    .catch(() => { throw new Error('Dale\'s server did not answer'); });
  expect([answer.status, answer.headers.get('access-control-allow-origin')], 'The app cannot load anything from this address').toEqual([200, origin]);
});

it('is the same Dale at both addresses', async () => {
  const script = async (address: string) => {
    const page = await fetch(address, { signal: AbortSignal.timeout(45_000), cache: 'no-store' });
    return entryScript(await page.text());
  };
  // In the minute a new version is published the two can differ.
  for (let left = 3; ; left--) {
    const [old, own] = await Promise.all([script('https://jwchr.github.io/dale/'), script('https://dale.jeffchristman.com/')]);
    if (old && old === own) return;
    if (!left) throw new Error('dale.jeffchristman.com does not show the version published on GitHub');
    await new Promise(resolve => setTimeout(resolve, 30_000));
  }
}, 240_000);

it('is still saving buses and finishing Stats days', async () => {
  const health = { ...await get('/v1/collection') as JobHealth, running: (await get('/v1/transit-trouble') as JobHealth).running };
  expect(health.running?.lastCompletedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(stuckJobProblems(health, Date.now())).toEqual([]);
});

it('timed most of yesterday\'s buses at Port Authority', async () => {
  const health = await get('/v1/collection') as LimitHealth;
  expect(terminalProblems(ds, health.arrivalConfidence?.days?.atTerminal, Date.now())).toEqual([]);
});

it('gives riders the train timetable NJ Transit publishes, for at least two more weeks', async () => {
  const [published, zip] = await Promise.all(['https://jwchr.github.io/dale/data/rail.json', 'https://www.njtransit.com/rail_data.zip']
    .map((url) => fetch(url, { signal: AbortSignal.timeout(45_000) })));
  expect([published!.status, zip!.status]).toEqual([200, 200]);
  const riders = parseRailSchedule(await published!.json());
  expect(riders.feedStart <= today).toBe(true);
  expect(riders.feedEnd >= addDays(today, 14)).toBe(true);
  // Walks to stations are measured by hand and matched by name, so a renamed station would quietly stop being offered.
  const walked = JSON.parse(readFileSync('public/data/walks.json', 'utf8')) as { stations: { at: Record<string, unknown> } };
  const names = new Set(riders.stations.map((station) => station.name));
  expect(Object.keys(walked.stations.at).filter((name) => !names.has(name))).toEqual([]);
  const changed = changedRailDates(riders, buildRailSchedule(readRailZip(new Uint8Array(await zip!.arrayBuffer()))), today);
  // .github/workflows/train-timetable.yml looks four times a day, so a new file reaches riders the same day. A failure here
  // means it did not: read that workflow's last run.
  const newSince = Date.parse(zip!.headers.get('last-modified') ?? '');
  if (changed.length && Date.now() - newSince < 24 * 3_600_000) say(`Catching up: NJ Transit changed its trains for ${changed.join(', ')} within the last day.`);
  else expect(changed).toEqual([]);
});

it('has room left everywhere it saves, and has dropped nothing', async () => {
  // A Stats job that is out of room says "waiting" for a few seconds at each new try, so one look can miss it.
  const problems = new Set<string>(timetableRoom(timetableBytes)), old = new Set<string>(), agency = new Set<string>();
  const [status, pabtGates, latest, fleet] = await Promise.all([
    get('/v1/status'), get('/v1/pabt-gates'), get('/v1/latest'), get('/v3/fleet'),
  ]) as [LimitHealth['status'], LimitHealth['pabtGates'], LimitHealth['latest'], LimitHealth['fleet']];
  for (let look = 0; look < 3; look++) {
    if (look) await wait(15);
    const health = await get('/v1/collection') as LimitHealth;
    for (const problem of limitProblems({ ...health, status, pabtGates, latest, fleet }, Date.now())) problems.add(problem);
    for (const day of catchingUp(health, Date.now())) old.add(day);
    for (const gap of agencyGaps(health, Date.now())) agency.add(gap);
  }
  // Known and being worked through, so they are listed without failing the check.
  for (const day of old) say(`Catching up: ${day}`);
  for (const gap of agency) say(`NJ Transit’s side: ${gap}`);
  expect([...problems]).toEqual([]);
});

/** Two buses a line, a third and two thirds through its day, each at a stop halfway along with a time NJ Transit gives. */
function sample(date: string): { line: string; query: string }[] {
  const { patterns, routes } = byId(ds), byLine = new Map<string, Departure[]>();
  const middles = new Map(ds.patterns.map((p) => [p.id, Math.floor(p.stopIds.length / 2)]));
  for (const dep of departuresOn(ds, { date, stopIds: new Set(ds.patterns.map((p) => p.stopIds[middles.get(p.id)!]!)) })) {
    const line = corridorLine(routes.get(patterns.get(dep.pattern.id)?.routeId ?? '')?.shortName);
    // After midnight a date's list still holds the evening before's last buses.
    if (line && dep.serviceDate === date && dep.stopIndex === middles.get(dep.pattern.id)) byLine.set(line, [...(byLine.get(line) ?? []), dep]);
  }
  return CORRIDOR_LINES.flatMap((line) => {
    const keys = (byLine.get(line) ?? []).map((dep) => confidenceKeyFor(ds, dep)).filter((k) => k !== undefined);
    return [1, 2].flatMap((n) => { const key = keys[Math.floor(keys.length * n / 3)]; return key ? [{ line, query: confidenceQueryString(key) }] : []; });
  });
}

// Both places are public. This check would have caught the search that failed from its release on Dec 22 until Dec 26.
it('works out road times for "Get me to New York"', async () => {
  const response = await fetch(`${api}/v1/road-times`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://jwchr.github.io' }, signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({ origin: { lat: 40.9287, lon: -74.0385 }, stops: [{ id: 'station', lat: 40.9352, lon: -74.0293 }] }),
  });
  expect(response.status, 'Road times are down: every bus in "Get me to New York" shows no drive time').toBe(200);
  const { stops } = await response.json() as { stops: { id: string; driveMeters: number; driveMin: number }[] };
  expect(stops).toHaveLength(1);
  expect(stops[0]!.driveMeters).toBeGreaterThan(1_000);
  expect(stops[0]!.driveMeters).toBeLessThan(5_000);
  expect(stops[0]!.driveMin).toBeGreaterThan(0);
});

it('looked for a new bus timetable last night, and took it if there was one', async () => {
  // GitHub gives anyone these runs, but few times an hour without a token.
  const runs = await github({ token: process.env.GITHUB_TOKEN, repository: 'jwchr/dale' }).runs(WORKFLOW);
  expect(lookProblems(runs, Date.now())).toEqual([]);
});

// One look of the server's 120 a day. TomTom draws its roads anew now and then, and a road it no longer reads as ours is left out.
it('has the live traffic on both roadways into the city', async () => {
  const response = await fetch(api + ROAD_AHEAD_PATH, { headers: { origin: 'https://jwchr.github.io' }, signal: AbortSignal.timeout(45_000) });
  expect(response.status, 'The Car page has no live traffic picture').toBe(200);
  const answer: unknown = await response.json();
  expect(isRoadAhead(answer), 'The Car page cannot read the live traffic').toBe(true);
  const { local, express } = answer as RoadAheadAnswer;
  expect({ local: Boolean(local), express: Boolean(express) }, 'TomTom no longer reads this roadway the way Dale draws it').toEqual({ local: true, express: true });
});
