import { describe, expect, it } from 'vitest';
import { systemHealth } from '../../src/domain/systemHealth';

const status = (vehicles: string, updates: string) => ({ v: 1, vehicles: { state: vehicles }, updates: { state: updates } });
const collection = (raw: string, archive: string, arrivals: number) => ({ v: 1, collection: { rawArchive: { reason: raw }, archive: { reason: archive } }, arrivalConfidence: { arrivals } });
const lights = (rows: ReturnType<typeof systemHealth>) => rows.map(r => `${r.key}:${r.light}`);

describe('systemHealth', () => {
  it('all five working', () => {
    const rows = systemHealth(status('ok', 'ok'), collection('ready', 'ready', 14783));
    expect(lights(rows)).toEqual(['vehicles:ok', 'updates:ok', 'raw:ok', 'archive:ok', 'arrivals:ok']);
    expect(rows.every(r => r.why[0] === 'Working' && r.why[1] === 'Funciona')).toBe(true);
  });

  it('names each failure in plain words', () => {
    const rows = systemHealth(status('stale', 'unavailable'), collection('archive-error', 'sql-write-budget', 0));
    expect(lights(rows)).toEqual(['vehicles:problem', 'updates:problem', 'raw:problem', 'archive:problem', 'arrivals:problem']);
    expect(rows.map(r => r.why[0])).toEqual([
      'Not working: no new data in 2 minutes', 'Not working: no usable data from NJ Transit',
      'Not working: uploads failing', 'Paused: daily write limit reached', 'Not working: 0 arrivals counted',
    ]);
  });

  it('an unknown state or reason is a problem, never working', () => {
    const rows = systemHealth(status('weird', 'ok'), collection('something-new', 'ready', 5));
    expect(rows[0]).toMatchObject({ light: 'problem', why: ['Not working', 'No funciona'] });
    expect(rows[2]).toMatchObject({ light: 'problem', why: ['Not working', 'No funciona'] });
  });

  it('a failed or malformed answer is not checked, not a guess', () => {
    expect(lights(systemHealth(null, null))).toEqual(['vehicles:unknown', 'updates:unknown', 'raw:unknown', 'archive:unknown', 'arrivals:unknown']);
    expect(lights(systemHealth({ v: 1 }, { collection: [] }))).toEqual(['vehicles:unknown', 'updates:unknown', 'raw:unknown', 'archive:unknown', 'arrivals:unknown']);
    expect(systemHealth(null, null)[0]?.why).toEqual(['Could not check', 'No se pudo revisar']);
  });

  it('says plainly when feed data does not agree', () => {
    expect(systemHealth(status('invalid', 'invalid'), null)[1]?.why).toEqual(['Not working: the data does not agree', 'No funciona: los datos no coinciden']);
  });

  it('the operation limit is a pause, not an unnamed failure', () => {
    const rows = systemHealth(status('ok', 'ok'), collection('free-operation-budget', 'ready', 5));
    expect(rows[2]).toMatchObject({ light: 'problem', why: ['Paused: operation limit reached', 'En pausa: límite de operaciones alcanzado'] });
  });

  it('an upload in progress is working; one stuck over 2 hours is a problem', () => {
    const now = 1_800_000_000_000;
    const archiving = (at: number | undefined) => ({ v: 1, collection: { rawArchive: { reason: 'ready' }, archive: { reason: 'archiving', lastAttemptAt: at } }, arrivalConfidence: { arrivals: 5 } });
    expect(systemHealth(status('ok', 'ok'), archiving(now - 60_000), now)[3]).toMatchObject({ light: 'ok', why: ['Working: saving now', 'Funciona: guardando ahora'] });
    expect(systemHealth(status('ok', 'ok'), archiving(now - 3 * 3_600_000), now)[3]).toMatchObject({ light: 'problem', why: ['Not working: an upload stopped partway', 'No funciona: una subida se detuvo a medias'] });
    expect(systemHealth(status('ok', 'ok'), archiving(undefined), now)[3]?.light).toBe('problem');
  });

  it('raw saving that quietly stopped is a problem even when the reason still says ready', () => {
    const now = 1_800_000_000_000;
    const saved = (raw: object) => ({ v: 1, collection: { rawArchive: { reason: 'ready', ...raw }, archive: { reason: 'ready' } }, arrivalConfidence: { arrivals: 5 } });
    const light = (raw: object) => systemHealth(status('ok', 'ok'), saved(raw), now)[2];
    expect(light({ lastSavedAt: now - 30_000 })?.light).toBe('ok');
    expect(light({ lastSavedAt: now - 9 * 60_000 })?.light).toBe('ok');
    expect(light({ lastSavedAt: now - 10 * 60_000 })).toMatchObject({ light: 'problem', why: ['Not working: nothing saved in the last 10 minutes', 'No funciona: nada guardado en los últimos 10 minutos'] });
    expect(light({ lastSavedAt: null })?.light).toBe('problem');
    expect(light({})?.light).toBe('ok'); // an older server does not say
    // A named reason keeps its own words.
    expect(light({ reason: 'sql-write-budget', lastSavedAt: now - 3_600_000 })?.why[0]).toBe('Paused: daily write limit reached');
  });
});
