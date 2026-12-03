import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
// @ts-expect-error pure ESM build helper without declaration files
import { isLineListLabel, labelFitsSource, lineListLabel, routeList, sourceLabel } from '../../scripts/schedule-label.mjs';

const SHA = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const ds = (feedVersion: string, lines: string[]) => ({ meta: { feedVersion }, routes: lines.map((shortName, i) => ({ id: `r${i}`, shortName })) });

describe('schedule label for a same NJ Transit file with a new line list', () => {
  it('keeps the legacy 12-character file label for a normal build', () => {
    expect(sourceLabel(SHA)).toBe('aaaaaaaaaaaa');
    const d = ds(sourceLabel(SHA), ['165']);
    expect(labelFitsSource(d, SHA)).toBe(true); expect(isLineListLabel(d, SHA)).toBe(false);
  });
  it('derives a line-list label from the file hash plus the sorted, unique route numbers only', () => {
    const d = ds('', ['168', '163S', '165', '163S']);
    expect(routeList(d)).toEqual(['163S', '165', '168']);
    const expected = createHash('sha256').update(`dale-line-list-v1\n${SHA}\n163S,165,168`).digest('hex').slice(0, 12);
    expect(lineListLabel(SHA, d)).toBe(expected);
    expect(lineListLabel(SHA, ds('', ['165', '168', '163S']))).toBe(expected);
    expect(lineListLabel(SHA, ds('', ['165']))).not.toBe(expected);
    expect(lineListLabel(OTHER, d)).not.toBe(expected);
    expect(expected).toMatch(/^[a-f0-9]{12}$/); expect(expected).not.toBe(sourceLabel(SHA));
  });
  it('accepts a line-list label only for the same file and the same lines', () => {
    const lines = ['163S', '165'], d = ds(lineListLabel(SHA, ds('', lines)), lines);
    expect(labelFitsSource(d, SHA)).toBe(true); expect(isLineListLabel(d, SHA)).toBe(true);
    expect(labelFitsSource(d, OTHER)).toBe(false);
    expect(labelFitsSource({ ...d, routes: [...d.routes, { id: 'x', shortName: '127' }] }, SHA)).toBe(false);
  });
  it('refuses a malformed hash and an unrelated label', () => {
    expect(labelFitsSource(ds('aaaaaaaaaaaa', ['165']), 'a'.repeat(63))).toBe(false);
    expect(labelFitsSource(ds('0123456789ab', ['165']), SHA)).toBe(false);
    expect(isLineListLabel(ds('0123456789ab', ['165']), SHA)).toBe(false);
  });
});
