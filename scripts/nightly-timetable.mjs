// Takes NJ Transit's new bus timetable between 2 and 4 AM Eastern, without asking anyone (Jeff, Dec 31, 2026: "shouldn't
// you just auto load it instead of waiting for me to say okay?"; D145, docs/plans/2026-12-31-automatic-timetable.md).
// It starts the same three runs of live-worker.yml a person starts, in the same order, and reads their answers. Every
// check stays there; this only passes on which version and timetable to replace. It holds no NJ Transit or Cloudflare secret.
import { addDays, localYmd, zonedWallTime } from '../src/domain/time.ts';

const EASTERN = 'America/New_York', MINUTE = 60_000;
export const WORKFLOW = 'bus-timetable.yml';
const DEPLOY = 'live-worker.yml';
const CONTEXT = /^[a-f0-9]{12}:[a-f0-9]{64}$/, VERSION = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const TRIES = 3;
/** A job may last six hours, and the work itself up to an hour when GitHub is slow. */
const LONGEST_WAIT = 240 * MINUTE;

const at = (ymd, hour, minute) => zonedWallTime(+ymd.slice(0, 4), +ymd.slice(4, 6), +ymd.slice(6), hour, minute, EASTERN);

/**
 * Which night a start at this moment works for, or nothing. GitHub starts timed runs 3 to 8 hours late here, so one that
 * starts from 10 PM on waits for 2 AM, and one after 3:20 AM is too late to finish by 4. No switch starts after 3:35, and
 * live-worker.yml itself changes nothing from 3:50 on: from there a deploy takes about six minutes (Dec 30, 2026).
 */
export function nightOf(now) {
  const today = localYmd(now, EASTERN);
  for (const night of [today, addDays(today, 1)]) {
    const opens = at(night, 2, 0), closes = at(night, 3, 20);
    if (now >= opens - LONGEST_WAIT && now <= closes) return { night, opens, closes, lastSwitch: closes + 15 * MINUTE, lastUpload: closes + 30 * MINUTE };
  }
}

/** The night a finished run looked for a new timetable, or nothing: a start outside those hours stops at once, and a hand start or a cancelled run counts for no night. */
export function lookOf(run) {
  if (run.event !== 'schedule' || run.status !== 'completed' || run.conclusion === 'cancelled' || run.conclusion === 'skipped') return;
  return nightOf(Date.parse(run.created_at))?.night;
}

/** Until its first nights are over, a missing look is no problem. */
const LOOKS_DUE = '20270104';

/** What the daily check (tests/real) says about the nights that are over at 4 AM: the last one failed, or none finished in the last three. A night still going may yet be tried again. */
export function lookProblems(runs, now) {
  const today = localYmd(now, EASTERN), over = now > at(today, 4, 0) ? today : addDays(today, -1);
  const looks = runs.map((run) => ({ night: lookOf(run), good: run.conclusion === 'success' })).filter(({ night }) => night && night <= over);
  const last = looks.map(({ night }) => night).sort().at(-1), goodSince = (day) => looks.some(({ night, good }) => good && night >= day);
  if (last && !goodSince(last)) return ['The last look for NJ Transit\'s new bus timetable failed, so riders may have the old one. Read the newest red "Bus timetable" run.'];
  return over >= LOOKS_DUE && !goodSince(addDays(over, -2)) ? ['Nobody has looked for a new NJ Transit bus timetable in three nights ("Bus timetable" runs).'] : [];
}

/** GitHub's own requests, for one repository. `request` is `fetch`, or a made-up one in tests. */
export function github({ token, repository, request = fetch }) {
  const call = async (path, body) => {
    const response = await request(`https://api.github.com/repos/${repository}/actions/${path}`, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(60_000),
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return response;
  };
  const json = async (path, body) => (await call(path, body)).json();
  return {
    runs: async (workflow) => (await json(`workflows/${workflow}/runs?branch=main&per_page=100`)).workflow_runs,
    run: (id) => json(`runs/${id}`),
    start: async (workflow, inputs) => (await json(`workflows/${workflow}/dispatches`, { ref: 'main', inputs, return_run_details: true })).workflow_run_id,
    log: async (id) => {
      const { jobs } = await json(`runs/${id}/jobs`);
      return (await call(`jobs/${jobs[0].id}/logs`)).text();
    },
  };
}

/** Reads often enough to be quick, and rides out a few answers GitHub fails to give. */
async function patiently(read, sleep, tries = 5) {
  for (let left = tries - 1; ; left--) {
    try { return await read(); } catch (error) { if (!left) throw error; await sleep(15_000); }
  }
}

/** One run of the deploy workflow, to its end. The start itself is never repeated: a second one could switch twice. */
async function deploy(gh, mode, pins, { sleep, clock, say, own }) {
  // One run goes and one waits; a third would push out the one waiting, which may be somebody's own deploy.
  if ((await patiently(() => gh.runs(DEPLOY), sleep)).some((run) => run.status !== 'completed' && !own.has(run.id))) throw new Error('another deploy is running');
  const id = await gh.start(DEPLOY, { history_collection: mode, ...pins });
  if (!Number.isSafeInteger(id)) throw new Error(`GitHub did not say which run ${mode} is`);
  own.add(id);
  say(`${mode}: run ${id}`);
  for (const until = clock() + 45 * MINUTE; ;) {
    const { status, conclusion } = await patiently(() => gh.run(id), sleep);
    if (status === 'completed') {
      if (conclusion !== 'success') throw new Error(`${mode} ended with ${conclusion} (run ${id})`);
      return id;
    }
    if (clock() > until) throw new Error(`${mode} did not finish (run ${id})`);
    await sleep(15_000);
  }
}

/** The one line of a run's log that holds its answer. A log can come a little after its run ends. */
async function answer(gh, id, label, sleep) {
  return patiently(async () => {
    const lines = (await gh.log(id)).split('\n').flatMap((line) => { const from = line.indexOf(`${label}: {`); return from < 0 ? [] : [line.slice(from + label.length + 2)]; });
    if (lines.length !== 1) throw new Error(`run ${id} did not print its answer once`);
    return JSON.parse(lines[0]);
  }, sleep);
}

/** `true` when a new timetable went in, `false` when there was nothing to do. Anything else is thrown, and the old timetable stays. */
export async function takeNewTimetable({ gh, runId, clock = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), say = console.log }) {
  const mine = await patiently(() => gh.run(runId), sleep), byHand = mine.event === 'workflow_dispatch';
  const turn = nightOf(Date.parse(mine.created_at));
  let failedBefore = false;
  if (!byHand) {
    if (!turn) { say('Outside the night hours: nothing to do.'); return false; }
    while (clock() < turn.opens) await sleep(Math.min(turn.opens - clock(), 10 * MINUTE));
    const looks = (await patiently(() => gh.runs(WORKFLOW), sleep)).filter((run) => run.id !== mine.id && lookOf(run) === turn.night);
    if (looks.some(({ conclusion }) => conclusion === 'success')) { say('Already looked tonight.'); return false; }
    if (looks.length >= TRIES) throw new Error(`${TRIES} looks failed tonight`);
    if (clock() > turn.closes) throw new Error('too late tonight to finish by 4 AM');
    failedBefore = looks.length > 0;
  }
  const steps = { sleep, clock, say, own: new Set() };
  const check = await answer(gh, await deploy(gh, 'schedule-check', {}, steps), 'Schedule check (aggregate counts and dates only)', sleep);
  if (typeof check.sameSourceFile !== 'boolean' || !CONTEXT.test(check.deployedContext)) throw new Error('the check gave no readable answer');
  // After a failed look the file can be in while its switch went wrong, so the server is asked too: this run is red unless it is well.
  if (check.sameSourceFile && !failedBefore) { say('Riders already have NJ Transit\'s newest timetable.'); return false; }
  const { pins } = await answer(gh, await deploy(gh, 'qualify-enabled', {}, steps), 'Enabled qualification observation', sleep);
  if (!CONTEXT.test(pins?.canonicalContext) || !VERSION.test(pins?.versionId)) throw new Error('the server\'s version could not be read');
  if (pins.canonicalContext !== check.deployedContext) throw new Error('the timetable changed while it was being checked');
  if (check.sameSourceFile) { say('Riders already have NJ Transit\'s newest timetable, and the server is well.'); return false; }
  // The switch must not slide into the morning, however slow the checks were. A hand start only looks by day.
  if (!turn || clock() < turn.opens || clock() > turn.lastSwitch) {
    if (byHand) { say('NJ Transit has a new timetable. It goes in tonight.'); return false; }
    throw new Error('too late tonight to switch by 4 AM');
  }
  await deploy(gh, 'rollover-enabled', { canonical_context_key: pins.canonicalContext, expected_worker_version: pins.versionId, upload_before: String(turn.lastUpload / 1000) }, steps);
  say('NJ Transit\'s new timetable is in.');
  return true;
}

if (import.meta.main) {
  try {
    if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.GITHUB_REPOSITORY !== 'jwchr/dale') throw new Error('runs on main only');
    await takeNewTimetable({ gh: github({ token: process.env.GITHUB_TOKEN, repository: process.env.GITHUB_REPOSITORY }), runId: Number(process.env.GITHUB_RUN_ID) });
  } catch (error) {
    console.error(`The new timetable was not taken: ${error.message}. If the switch had not begun, riders keep the one they have.`);
    process.exitCode = 1;
  }
}
