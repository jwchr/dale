import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LiveRailBoard } from '../../src/ui/LiveRailBoard';
import { strings } from '../../src/ui/i18n';
import { railStatusEs } from '../../src/ui/railStrings';

const at = Date.parse('2026-12-15T13:14:00Z');
const dep = (trainId: string, status: string | null) =>
  ({ trainId, line: null, lineCode: 'MC', destination: 'Dover', scheduledAt: at, track: '2', status, secondsLate: null, updatedAt: at });
const board = (statuses: (string | null)[]) =>
  ({ state: 'ok' as const, station: 'NY' as const, receivedAt: at, stale: false, departures: statuses.map((s, i) => dep(String(6000 + i), s)) });

describe('live train status words', () => {
  it('translates the words NJ Transit posts into Spanish', () => {
    expect(railStatusEs('BOARDING')).toBe('Abordando');
    expect(railStatusEs('All Aboard')).toBe('Última llamada');
    expect(railStatusEs('CANCELLED')).toBe('Cancelado');
    expect(railStatusEs('in 6 Min')).toBe('En 6 min');
    expect(railStatusEs('in  14 Min ')).toBe('En 14 min');
  });

  it('shows an unknown word exactly as NJ Transit sent it', () => {
    expect(railStatusEs('BUS SUBSTITUTION')).toBe('BUS SUBSTITUTION');
    expect(railStatusEs('in 6 Minutes late')).toBe('in 6 Minutes late');
  });

  it('the Spanish board shows Spanish status words; the English board keeps NJ Transit wording', () => {
    const statuses = ['BOARDING', 'All Aboard', 'in 2 Min', 'CANCELLED', null];
    const es = renderToStaticMarkup(createElement(LiveRailBoard, { board: board(statuses), t: strings.es, lang: 'es', now: at }));
    expect(es).toContain('>Abordando<');
    expect(es).toContain('>Última llamada<');
    expect(es).toContain('>En 2 min<');
    expect(es).toContain('>Cancelado<');
    expect(es).not.toMatch(/BOARDING|All Aboard|CANCELLED|in 2 Min/);
    const en = renderToStaticMarkup(createElement(LiveRailBoard, { board: board(statuses), t: strings.en, lang: 'en', now: at }));
    expect(en).toContain('>BOARDING<');
    expect(en).toContain('>All Aboard<');
    expect(en).toContain('>in 2 Min<');
  });
});
