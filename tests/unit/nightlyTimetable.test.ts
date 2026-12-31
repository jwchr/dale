import { describe, expect, it } from 'vitest';
// @ts-expect-error The Node script is plain JavaScript.
import { github, lookOf, lookProblems, nightOf, takeNewTimetable } from '../../scripts/nightly-timetable.mjs';

const OLD = `aaaaaaaaaaaa:${'1'.repeat(64)}`, OTHER = `bbbbbbbbbbbb:${'2'.repeat(64)}`, VERSION = '12345678-1234-1234-1234-123456789abc';
const est = (clock: string) => Date.parse(`${clock}:00-05:00`), MINUTE = 60_000;
interface Run { id: number; event: string; status: string; conclusion: string | null; created_at: string }
const run = (id: number, created: number, conclusion: string | null = 'success', event = 'schedule'): Run =>
  ({ id, event, status: conclusion ? 'completed' : 'in_progress', conclusion, created_at: new Date(created).toISOString() });

/** A made-up GitHub, and a clock that only moves when the script waits. */
function harness({ created, now = created, event = 'schedule', earlier = [] as Run[], same = false, checked = OLD, pinned = OLD, version = VERSION, ends = {} as Record<string, string | null>, log = undefined as string | undefined, slow = 0, deploying = false }: {
  created: number; now?: number; event?: string; earlier?: Run[]; same?: boolean; checked?: string; pinned?: string; version?: string; ends?: Record<string, string | null>; log?: string; slow?: number; deploying?: boolean }) {
  let time = now;
  const started: { mode: string; at: number; pins: Record<string, string> }[] = [];
  const mode = (id: number) => started[id - 100]!.mode;
  const line = (id: number) => log ?? (mode(id) === 'schedule-check'
    ? `Schedule check (aggregate counts and dates only): ${JSON.stringify({ sameSourceFile: same, deployedContext: checked })}`
    : `Enabled qualification observation: ${JSON.stringify({ v: 2, pins: { versionId: version, canonicalContext: pinned } })}`);
  const gh = {
    runs: async (workflow: string) => workflow === 'live-worker.yml' ? [run(50, created, deploying ? null : 'success', 'workflow_dispatch')] : [run(1, created, null, event), ...earlier],
    run: async (id: number) => {
      if (id === 1) return run(1, created, null, event);
      time += slow * MINUTE;
      const end = Object.hasOwn(ends, mode(id)) ? ends[mode(id)]! : 'success';
      return { status: end ? 'completed' : 'in_progress', conclusion: end };
    },
    start: async (_: string, { history_collection, ...pins }: Record<string, string>) => started.push({ mode: history_collection!, at: time, pins }) + 99,
    log: async (id: number) => `deploy\tstep\t2027-01-05T07:00:00Z before\n2027-01-05T07:00:01Z ${line(id)}\nafter\n`,
  };
  const take = () => takeNewTimetable({ gh, runId: 1, clock: () => time, sleep: async (ms: number) => { time += ms; }, say: () => {} }) as Promise<boolean>;
  return { take, started, modes: () => started.map(({ mode }) => mode), time: () => time };
}

describe('the night hours', () => {
  it('work for the coming night from 10 PM, and for tonight until 3:20 AM', () => {
    expect([['2027-01-04T21:59'], ['2027-01-04T22:00'], ['2027-01-05T00:10'], ['2027-01-05T03:20'], ['2027-01-05T03:21'], ['2027-01-05T14:00']].map(([clock]) => nightOf(est(clock!))?.night))
      .toEqual([undefined, '20270105', '20270105', '20270105', undefined, undefined]);
  });
  it('never ask for a longer wait than a job may last when the clocks change', () => {
    // Nov 7, 2027 has 1 AM twice, so four hours before 2 AM is 11 PM. Mar 14, 2027 has no 2 AM, and 3 AM stands for it.
    expect(nightOf(Date.parse('2027-11-06T22:59:00-04:00'))).toBeUndefined();
    expect(nightOf(Date.parse('2027-11-06T23:00:00-04:00'))).toMatchObject({ night: '20271107', opens: Date.parse('2027-11-07T02:00:00-05:00') });
    expect(nightOf(Date.parse('2027-03-13T22:30:00-05:00'))).toMatchObject({ night: '20270314', opens: Date.parse('2027-03-14T03:00:00-04:00') });
  });
});

describe('taking a new timetable', () => {
  it('waits for 2 AM, then checks, reads the version and switches with exactly those pins', async () => {
    const h = harness({ created: est('2027-01-04T22:30') });
    expect(await h.take()).toBe(true);
    expect(h.modes()).toEqual(['schedule-check', 'qualify-enabled', 'rollover-enabled']);
    expect(h.started[0]!.at).toBe(est('2027-01-05T02:00'));
    expect(h.started[2]!.pins).toEqual({ canonical_context_key: OLD, expected_worker_version: VERSION, upload_before: String(est('2027-01-05T03:50') / 1000) });
    expect(h.started[0]!.pins).toEqual({});
  });
  it('goes at once inside the hours, and changes nothing when riders have the newest file', async () => {
    const h = harness({ created: est('2027-01-05T02:40'), same: true });
    expect(await h.take()).toBe(false);
    expect(h.started).toMatchObject([{ mode: 'schedule-check', at: est('2027-01-05T02:40') }]);
  });
  it('starts nothing by day, but does when a person starts it', async () => {
    const created = est('2027-01-05T14:00');
    const timed = harness({ created }), byHand = harness({ created, event: 'workflow_dispatch', same: true });
    expect(await timed.take()).toBe(false);
    expect(timed.modes()).toEqual([]);
    await byHand.take();
    expect(byHand.modes()).toEqual(['schedule-check']);
    // By day it finds the new file and leaves the switch to the night.
    const found = harness({ created, event: 'workflow_dispatch' }), late = harness({ created: est('2027-01-04T23:00'), event: 'workflow_dispatch' }), atNight = harness({ created: est('2027-01-05T02:20'), event: 'workflow_dispatch' });
    expect([await found.take(), await late.take(), await atNight.take()]).toEqual([false, false, true]);
    expect([found, late].map(h => h.modes())).toEqual(Array(2).fill(['schedule-check', 'qualify-enabled']));
  });
  it('looks once a night, tries a failed look again, and stops after three', async () => {
    const created = est('2027-01-05T02:50'), before = (n: number, conclusion: string, event?: string) => run(10 + n, est('2027-01-05T02:00') - n * 60 * MINUTE, conclusion, event);
    const done = harness({ created, earlier: [before(1, 'failure'), before(0, 'success')] });
    expect(await done.take()).toBe(false);
    expect(done.modes()).toEqual([]);
    // Cancelled runs, a start by hand and last night's look do not count.
    const again = harness({ created, earlier: [before(0, 'failure'), before(1, 'cancelled'), before(2, 'success', 'workflow_dispatch'), run(9, est('2027-01-04T02:10'))] });
    expect(await again.take()).toBe(true);
    // The switch can go in and then fail its proof: the next look is green only when the server is well.
    const after = { created, same: true, earlier: [before(0, 'failure')] }, well = harness(after), sick = harness({ ...after, ends: { 'qualify-enabled': 'failure' } });
    expect(await well.take()).toBe(false);
    expect(well.modes()).toEqual(['schedule-check', 'qualify-enabled']);
    await expect(sick.take()).rejects.toThrow('qualify-enabled ended with failure');
    const enough = harness({ created, earlier: [before(0, 'failure'), before(1, 'failure'), before(2, 'timed_out')] });
    await expect(enough.take()).rejects.toThrow('3 looks failed');
    expect(enough.modes()).toEqual([]);
  });
  it('does not begin late when it had to queue behind another run', async () => {
    const h = harness({ created: est('2027-01-05T00:30'), now: est('2027-01-05T03:21') });
    await expect(h.take()).rejects.toThrow('too late');
    expect(h.modes()).toEqual([]);
  });
  it.each(['schedule-check', 'qualify-enabled', 'rollover-enabled'])('stops at a failed %s', async (step) => {
    const h = harness({ created: est('2027-01-05T02:00'), ends: { [step]: 'failure' } });
    await expect(h.take()).rejects.toThrow(`${step} ended with failure`);
    expect(h.modes().at(-1)).toBe(step);
  });
  it('does not switch after 3:35 AM when the checks were slow, or behind a deploy somebody started', async () => {
    const slow = harness({ created: est('2027-01-05T03:19'), slow: 9 }), quick = harness({ created: est('2027-01-05T03:19'), slow: 7 });
    await expect(slow.take()).rejects.toThrow('too late');
    expect(slow.modes()).toEqual(['schedule-check', 'qualify-enabled']);
    expect(await quick.take()).toBe(true);
    const busy = harness({ created: est('2027-01-05T02:00'), deploying: true });
    await expect(busy.take()).rejects.toThrow('another deploy');
    expect(busy.modes()).toEqual([]);
  });
  it('gives up on a run that never ends', async () => {
    const h = harness({ created: est('2027-01-05T02:00'), ends: { 'schedule-check': null } });
    await expect(h.take()).rejects.toThrow('did not finish');
    expect(h.time() - est('2027-01-05T02:00')).toBeLessThan(47 * MINUTE);
  });
  it.each([
    ['the timetable changed in between', { pinned: OTHER }], ['the version is not one', { version: 'latest' }], ['the timetable key is not one', { checked: 'x; rm', pinned: 'x; rm' }],
    ['the answer is missing', { log: 'nothing here' }], ['the answer is there twice', { log: ['', ''].map(() => `Schedule check (aggregate counts and dates only): {"sameSourceFile":false,"deployedContext":"${OLD}"}`).join('\n') }],
  ])('never switches when %s', async (_, odd) => {
    const h = harness({ created: est('2027-01-05T02:00'), ...odd });
    await expect(h.take()).rejects.toThrow();
    expect(h.modes()).not.toContain('rollover-enabled');
  });
});

describe('what the daily check says', () => {
  const morning = est('2027-01-08T08:00'), night = (day: string, conclusion: string) => run(+day, est(`2027-01-${day}T02:00`), conclusion);
  it('is quiet after a good look, even one that needed a second try', () => {
    expect(lookProblems([night('08', 'failure'), run(5, est('2027-01-08T02:30')), night('07', 'success')], morning)).toEqual([]);
  });
  it('names a failed last night, and three nights without a look', () => {
    expect(lookProblems([night('08', 'failure'), night('07', 'success')], morning)).toEqual([expect.stringContaining('failed')]);
    expect(lookProblems([night('06', 'success')], morning)).toEqual([]);
    expect(lookProblems([night('05', 'success'), run(6, est('2027-01-07T14:00'))], morning)).toEqual([expect.stringContaining('three nights')]);
    expect(lookProblems([], morning)).toHaveLength(1);
    expect(lookProblems([], est('2027-01-02T08:00'))).toEqual([]);
  });
  it('waits for the night to be over before calling it failed', () => {
    const tonight = [night('08', 'failure'), run(6, est('2027-01-08T02:30'), null), night('07', 'success')];
    expect(lookProblems(tonight, est('2027-01-08T02:10'))).toEqual([]);
    expect(lookProblems(tonight, est('2027-01-08T04:01'))).toHaveLength(1);
    // Before tonight's look has come, two nights without one are not three.
    expect(lookProblems([night('05', 'success')], est('2027-01-08T00:25'))).toEqual([]);
  });
  it('does not take a daytime run for a look', () => {
    expect(lookOf(run(1, est('2027-01-08T14:00')))).toBeUndefined();
    expect(lookOf(run(1, est('2027-01-08T01:00'), null))).toBeUndefined();
  });
});

it('asks GitHub for a run\'s number when starting it, and never repeats a refused start', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body, text: async () => String(body) });
  const gh = github({ token: 't', repository: 'a/b', request: async (url: string, init: RequestInit) => { calls.push({ url, init }); return calls.length === 1 ? answer({ workflow_run_id: 7 }) : answer('', false); } });
  expect(await gh.start('live-worker.yml', { history_collection: 'schedule-check' })).toBe(7);
  expect(calls[0]!.url).toBe('https://api.github.com/repos/a/b/actions/workflows/live-worker.yml/dispatches');
  expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ref: 'main', inputs: { history_collection: 'schedule-check' }, return_run_details: true });
  await expect(gh.start('live-worker.yml', {})).rejects.toThrow('500');
  expect(calls).toHaveLength(2);
});
