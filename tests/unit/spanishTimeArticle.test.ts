import { describe, expect, it } from 'vitest';
import { strings } from '../../src/ui/i18n';

// Neon Dec 11 (#436): Spanish says "la 1:05" but "las 2:05".
describe('Spanish predicted time article', () => {
  it('uses la for one o\'clock and las otherwise', () => {
    expect(strings.es.busCheckPredictedAt('1:05 p.m.')).toBe('NJ Transit prevé la 1:05 p.m.');
    expect(strings.es.busCheckPredictedAt('11:05 a.m.')).toBe('NJ Transit prevé las 11:05 a.m.');
    expect(strings.es.busCheckPredictedAt('2:05 p.m.')).toBe('NJ Transit prevé las 2:05 p.m.');
  });
});
