import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRINTED_165_GATES, is165 } from '../../src/data/printed165Gates';
import { withPrintedCheck, type GateAnswer } from '../../src/domain/gate';

const posted = (gate: string, door?: string): GateAnswer =>
  ({ status: 'posted', gate, ...(door ? { door } : {}), observedAt: 1, source: 'njt-departurevision' });

describe('printed 165 gate rules kept in the app', () => {
  it('equal the owner-supplied timetable data', () => {
    const corridor = JSON.parse(readFileSync('public/data/corridor.json', 'utf8'));
    expect(PRINTED_165_GATES).toEqual(corridor.publishedGates);
  });

  it('apply to the 165 and its lettered services only', () => {
    for (const name of ['165', '165T', '165P', '165R', '165RF']) expect(is165(name)).toBe(true);
    for (const name of ['166', '1650', '16', '165 T', '', undefined]) expect(is165(name)).toBe(false);
  });
});

describe('warning when the live board and the printed schedule name different gates', () => {
  it('warns for a late local 165 the board still posts at 212', () => {
    const answer = withPrintedCheck(posted('212', '1'), PRINTED_165_GATES, 'local', 23 * 60 + 7, 'weekday');
    expect(answer).toMatchObject({ status: 'posted', gate: '212', door: '1', printed: { gate: '325', effective: '20250315' } });
  });

  it('stays quiet when both name the same gate, at the edges of the printed hours', () => {
    for (const minute of [360, 13 * 60, 1320]) {
      expect(withPrintedCheck(posted('212', '1'), PRINTED_165_GATES, 'local', minute, 'saturday')).not.toHaveProperty('printed');
    }
    expect(withPrintedCheck(posted('212', '1'), PRINTED_165_GATES, 'local', 1321, 'saturday')).toHaveProperty('printed.gate', '325');
    expect(withPrintedCheck(posted('325'), PRINTED_165_GATES, 'local', 24 * 60 + 30, 'sunday')).not.toHaveProperty('printed');
    expect(withPrintedCheck(posted('212', '1'), PRINTED_165_GATES, 'local', 25 * 60 + 1, 'sunday')).toHaveProperty('printed.gate', '80');
  });

  it('never changes the posted gate, and adds nothing without a posting or a printed rule', () => {
    const live = posted('310');
    expect(withPrintedCheck(live, PRINTED_165_GATES, 'T', 23 * 60, 'weekday')).toMatchObject({ gate: '310', printed: { gate: '324' } });
    expect(withPrintedCheck(live, undefined, 'T', 23 * 60, 'weekday')).toBe(live);
    expect(withPrintedCheck(live, PRINTED_165_GATES, 'no-such-service', 23 * 60, 'weekday')).toBe(live);
    const unknown: GateAnswer = { status: 'unknown' };
    expect(withPrintedCheck(unknown, PRINTED_165_GATES, 'local', 23 * 60, 'weekday')).toBe(unknown);
    const usual: GateAnswer = { status: 'usual', gate: '212', samples: 9 };
    expect(withPrintedCheck(usual, PRINTED_165_GATES, 'local', 23 * 60, 'weekday')).toBe(usual);
  });
});
