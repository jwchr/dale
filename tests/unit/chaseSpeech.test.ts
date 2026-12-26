import { expect, it } from 'vitest';
import { chaseSpeech, type ChaseMargin } from '../../src/domain/chaseSpeech';

const spare = (minutes: number): ChaseMargin => ({ minutes, kind: 'catch' });

it('announces the first reading and waits for two whole minutes of change from the last announcement', () => {
  const waiting = chaseSpeech(undefined, undefined, 0);
  expect(waiting.cue).toBeUndefined();
  const first = chaseSpeech(waiting.memory, spare(8), 0);
  expect(first.cue).toBe('start');
  const one = chaseSpeech(first.memory, spare(7), 30_000);
  expect(one.cue).toBeUndefined();
  const two = chaseSpeech(one.memory, spare(6), 31_000);
  expect(two.cue).toBe('margin');
  expect(chaseSpeech(two.memory, spare(6), 62_000).cue).toBeUndefined();
});

it('holds a two-minute change until exactly thirty seconds have elapsed', () => {
  const first = chaseSpeech(undefined, spare(8), 0);
  const early = chaseSpeech(first.memory, spare(10), 29_999);
  expect(early.cue).toBeUndefined();
  expect(chaseSpeech(early.memory, spare(10), 30_000).cue).toBe('margin');
});

it('announces tight even if the rounded number stays the same, once the limit allows it', () => {
  const first = chaseSpeech(undefined, spare(3), 0);
  const tight = { minutes: 3, kind: 'tight' } as const;
  const crossing = chaseSpeech(first.memory, tight, 5_000);
  expect(crossing.cue).toBeUndefined();
  expect(chaseSpeech(crossing.memory, tight, 30_000).cue).toBe('margin');
  expect(chaseSpeech(crossing.memory, spare(3), 30_000).cue).toBeUndefined();
});

it('announces becoming late immediately, and quiets repeated late readings', () => {
  const first = chaseSpeech(undefined, spare(0), 0);
  const late = chaseSpeech(first.memory, { minutes: 1, kind: 'late' }, 1_000);
  expect(late.cue).toBe('margin');
  expect(chaseSpeech(late.memory, { minutes: 3, kind: 'late' }, 2_000).cue).toBeUndefined();
});

it('says lost and late once when the signal comes and goes every second', () => {
  for (const reading of [spare(8), { minutes: 2, kind: 'late' } as const]) {
    let memory = chaseSpeech(undefined, reading, 0).memory;
    const cues: (string | undefined)[] = [];
    for (let second = 1; second <= 28; second++) {
      const next = chaseSpeech(memory, second % 2 ? undefined : reading, second * 1000);
      memory = next.memory; cues.push(next.cue);
    }
    expect(cues.filter(Boolean)).toEqual(['lost']);
    expect(chaseSpeech(memory, reading, 31_000).cue).toBe('returned');
  }
});

it('announces loss immediately and recovery once, even if it first comes back during the cooldown', () => {
  const first = chaseSpeech(undefined, spare(8), 0);
  const lost = chaseSpeech(first.memory, undefined, 1_000);
  expect(lost.cue).toBe('lost');
  expect(chaseSpeech(lost.memory, undefined, 32_000).cue).toBeUndefined();
  const early = chaseSpeech(lost.memory, spare(8), 5_000);
  expect(early.cue).toBeUndefined();
  const returned = chaseSpeech(early.memory, spare(8), 31_000);
  expect(returned.cue).toBe('returned');
  expect(chaseSpeech(returned.memory, spare(8), 62_000).cue).toBeUndefined();
});

it('says that the bus passed, was skipped or was cancelled even when no number was showing, once each', () => {
  const start = chaseSpeech(undefined, spare(5), 0);
  const lost = chaseSpeech(start.memory, undefined, 10_000);
  expect(lost.cue).toBe('lost');
  const there = chaseSpeech(lost.memory, undefined, 11_000, 'there');
  expect(there.cue).toBe('bus');
  expect(chaseSpeech(there.memory, undefined, 60_000, 'there').cue).toBeUndefined();
  const passed = chaseSpeech(there.memory, undefined, 61_000, 'passed');
  expect(passed.cue).toBe('bus');
  // Live answers that drop out and come back with the same news do not repeat it.
  const gap = chaseSpeech(passed.memory, undefined, 62_000);
  expect(gap.cue).toBeUndefined();
  expect(chaseSpeech(gap.memory, undefined, 100_000, 'passed').cue).toBeUndefined();
  // Before any number was ever worked out.
  expect(chaseSpeech(undefined, undefined, 0, 'passed').cue).toBe('bus');
});

it('says bus news once when it takes the number away, and says it again after tracking came back', () => {
  const start = chaseSpeech(undefined, spare(5), 0);
  const skipped = chaseSpeech(start.memory, undefined, 1_000, 'skipped');
  expect(skipped.cue).toBe('bus');
  expect(chaseSpeech(skipped.memory, undefined, 2_000).cue).toBeUndefined();
  const back = chaseSpeech(skipped.memory, spare(4), 40_000);
  expect(back.cue).toBe('returned');
  expect(chaseSpeech(back.memory, undefined, 41_000, 'skipped').cue).toBe('bus');
});

it('does not repeat earlier bus news when the reports come and go between two statuses', () => {
  let memory = chaseSpeech(undefined, spare(8), 0).memory;
  const cues = ['there', 'not reporting', 'there', 'not reporting', 'passed', 'not reporting', 'passed'].map((news, i) => {
    const next = chaseSpeech(memory, undefined, (i + 1) * 31_000, news);
    memory = next.memory;
    return next.cue;
  });
  expect(cues).toEqual(['bus', 'bus', undefined, undefined, 'bus', undefined, undefined]);
});

it('says once that the bus stopped reporting when it comes and goes every second, and again after a real return', () => {
  let memory = chaseSpeech(undefined, spare(8), 0).memory;
  const cues: (string | undefined)[] = [];
  for (let second = 1; second <= 28; second++) {
    const next = chaseSpeech(memory, second % 2 ? undefined : spare(8), second * 1000, second % 2 ? 'not reporting' : undefined);
    memory = next.memory; cues.push(next.cue);
  }
  expect(cues.filter(Boolean)).toEqual(['bus']);
  const back = chaseSpeech(memory, spare(8), 31_000);
  expect(back.cue).toBe('returned');
  expect(chaseSpeech(back.memory, undefined, 32_000, 'not reporting').cue).toBe('bus');
});
