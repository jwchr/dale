// The five plain checks at the top of "See everything we record" (the mock-up Jeff approved, Dec 3, 2026).
// Pure: reads the Worker's public /v1/status and /v1/collection answers as they arrived. A missing answer is "not checked",
// never a guess; anything that is not clearly working counts as a problem.

export type CheckLight = 'ok' | 'problem' | 'unknown';
export type HealthCheck = { key: string; en: string; es: string; light: CheckLight; why: [string, string] };

const WORKING: [string, string] = ['Working', 'Funciona'];
const NOT_CHECKED: [string, string] = ['Could not check', 'No se pudo revisar'];

// worker/service.ts feed states (aged() marks a feed stale after 2 minutes without new data).
const FEED_WORDS: Record<string, [string, string]> = {
  stale: ['Not working: no new data in 2 minutes', 'No funciona: sin datos nuevos en 2 minutos'],
  invalid: ['Not working: the data does not agree', 'No funciona: los datos no coinciden'], // used for both feeds (Neon on #391)
  unavailable: ['Not working: no usable data from NJ Transit', 'No funciona: NJ Transit no da datos útiles'],
};
// worker/raw-archive.ts and the archive's stop reasons.
const SAVE_WORDS: Record<string, [string, string]> = {
  'archive-error': ['Not working: uploads failing', 'No funciona: fallan las subidas'],
  'free-storage-budget': ['Paused: storage limit reached', 'En pausa: límite de espacio alcanzado'],
  'free-operation-budget': ['Paused: operation limit reached', 'En pausa: límite de operaciones alcanzado'],
  'sql-write-budget': ['Paused: daily write limit reached', 'En pausa: límite diario de escritura alcanzado'],
  'secret-response-rejected': ['Not working: an answer was refused for safety', 'No funciona: se rechazó una respuesta por seguridad'],
  disabled: ['Not working: turned off', 'No funciona: apagado'],
  waiting: ['Not working yet: starting', 'Aún no funciona: iniciando'],
};
const NOT_WORKING: [string, string] = ['Not working', 'No funciona'];
// worker/history-archive.ts marks 'archiving' when a batch starts and replaces it when the upload ends. A normal upload is
// working; one that started over 2 hours ago and never finished (the Worker stopped mid-upload) is a problem (CodeRabbit on #391).
const STUCK_MS = 2 * 3_600_000;
// Raw answers are saved about every 30 seconds, day and night. A stop that set no reason leaves 'ready' in place, so the
// newest save's age decides; 10 minutes leaves room for a server update.
export const RAW_QUIET_MS = 10 * 60_000;

const obj = (v: unknown): Record<string, unknown> | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const str = (v: unknown) => typeof v === 'string' ? v : null;

function feed(key: string, en: string, es: string, state: string | null): HealthCheck {
  if (state === null) return { key, en, es, light: 'unknown', why: NOT_CHECKED };
  return { key, en, es, light: state === 'ok' ? 'ok' : 'problem', why: state === 'ok' ? WORKING : FEED_WORDS[state] ?? NOT_WORKING };
}
function saving(key: string, en: string, es: string, part: Record<string, unknown> | null, now: number): HealthCheck {
  const reason = part ? str(part.reason) : null;
  if (reason === null) return { key, en, es, light: 'unknown', why: NOT_CHECKED };
  if (reason === 'archiving') {
    const at = typeof part?.lastAttemptAt === 'number' ? part.lastAttemptAt : null;
    return at !== null && now - at < STUCK_MS ? { key, en, es, light: 'ok', why: ['Working: saving now', 'Funciona: guardando ahora'] }
      : { key, en, es, light: 'problem', why: ['Not working: an upload stopped partway', 'No funciona: una subida se detuvo a medias'] };
  }
  // A server from before this field leaves it out; then the reason alone decides, as before.
  if (reason === 'ready' && part && 'lastSavedAt' in part && !(typeof part.lastSavedAt === 'number' && now - part.lastSavedAt < RAW_QUIET_MS)) {
    return { key, en, es, light: 'problem', why: ['Not working: nothing saved in the last 10 minutes', 'No funciona: nada guardado en los últimos 10 minutos'] };
  }
  return { key, en, es, light: reason === 'ready' ? 'ok' : 'problem', why: reason === 'ready' ? WORKING : SAVE_WORDS[reason] ?? NOT_WORKING };
}

/** status: the /v1/status body (or null if it failed); collection: the /v1/collection body (or null); now: when it was read. */
export function systemHealth(status: unknown, collection: unknown, now = Date.now()): HealthCheck[] {
  const st = obj(status), body = obj(collection), c = obj(body?.collection);
  const ac = obj(body?.arrivalConfidence);
  const arrivals = typeof ac?.arrivals === 'number' && Number.isFinite(ac.arrivals) ? ac.arrivals : null;
  return [
    feed('vehicles', 'Bus GPS', 'GPS de autobuses', st ? str(obj(st.vehicles)?.state) : null),
    feed('updates', 'Arrival predictions', 'Horarios previstos', st ? str(obj(st.updates)?.state) : null),
    saving('raw', 'Saving raw data', 'Guardando datos', obj(c?.rawArchive), now),
    saving('archive', 'Long-term archive', 'Archivo permanente', obj(c?.archive), now),
    arrivals === null ? { key: 'arrivals', en: 'Arrivals counted for history', es: 'Llegadas contadas', light: 'unknown', why: NOT_CHECKED }
      : { key: 'arrivals', en: 'Arrivals counted for history', es: 'Llegadas contadas', light: arrivals > 0 ? 'ok' : 'problem',
        why: arrivals > 0 ? WORKING : ['Not working: 0 arrivals counted', 'No funciona: 0 llegadas contadas'] },
  ];
}
