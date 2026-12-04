import { useEffect, useState } from 'react';
import type { Lang } from './i18n';
import { formatTime12, localYmd } from '../domain/time';
import { formatBytes as size, hourlyPace, isFresh, parseCollection, type CollectionStats } from '../domain/collectionStats';
import { flagWords, HEALTH_WORDS, itemLight, itemRecords, RECORDED_SOURCES, type Light } from '../domain/recordedSources';
import { systemHealth } from '../domain/systemHealth';

// Settings → "See everything we record". Every source and every kind of data saved from it, each with a light from the
// Worker's own feed check (Jeff, Dec 3, 2026). Counts and sizes come only from the Worker's public /v1/collection;
// numbers the Worker does not keep yet show N/A (Spanish N/D), never a guess.

const NOW: [string, string, string][] = [
  ['getVehiclePositions', 'Buses reporting', 'Autobuses reportando'],
  ['getTripUpdates', 'Bus trips with predictions', 'Viajes con horario previsto'],
  ['getAlerts', 'Bus alerts', 'Avisos de autobuses'],
  ['rail-getVehiclePositions', 'Trains reporting', 'Trenes reportando'],
  ['traffic-poll/crossingTimes', 'Crossings timed', 'Cruces medidos'],
  ['traffic-poll/incidents', '511NJ road events', 'Eventos viales 511NJ'],
];
const Dot = ({ light }: { light: Light | 'note' }) => <span className={`health-dot ${light}`} aria-hidden="true" />;

export function DataUsage({ api, lang, tz }: { api: string; lang: Lang; tz: string }) {
  const [s, setS] = useState<CollectionStats | null>(null);
  const [readAt, setReadAt] = useState(0); // when the answer arrived: every pace and age is measured from it, not from later renders
  const [err, setErr] = useState(false);
  const [body, setBody] = useState<unknown>(null); // the raw /v1/collection answer, for the five checks
  const [status, setStatus] = useState<unknown>(null); // /v1/status; stays null when it fails, so its checks say "Could not check"
  const [statusDone, setStatusDone] = useState(false); // a request still in flight is not "Could not check" (Neon on #391)
  useEffect(() => {
    let live = true;
    // A new address starts clean, so no answer from the old one is shown (Neon on #391).
    setS(null); setErr(false); setBody(null); setStatus(null); setStatusDone(false); setReadAt(0);
    fetch(`${api}/v1/status`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(d => { if (live) setStatus(d); }).catch(() => {})
      .finally(() => { if (live) setStatusDone(true); });
    fetch(`${api}/v1/collection`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(d => {
      const parsed = parseCollection(d);
      if (!live) return;
      setReadAt(Date.now()); setBody(d); // the five checks read the raw answer even when the statistics cannot (CodeRabbit on #391)
      if (parsed) setS(parsed); else setErr(true);
    }).catch(() => { if (live) { setReadAt(Date.now()); setErr(true); } });
    return () => { live = false; };
  }, [api]);
  const es = lang === 'es';
  const na = es ? 'N/D' : 'N/A'; // Spanish: no disponible
  const label = (en: string, sp: string) => es ? sp : en;
  const time = (t: number) => formatTime12(t, tz, lang);
  // A save from an earlier day names its date, so "4:00 AM" two days ago never reads as today (Neon on #391).
  const when = (t: number) => readAt && localYmd(t, tz) !== localYmd(readAt, tz)
    ? `${new Intl.DateTimeFormat(es ? 'es-US' : 'en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(t)}, ${time(t)}` : time(t);
  const countProblems = (n: number) => label(`${n} problem${n > 1 ? 's' : ''}`, `${n} problema${n > 1 ? 's' : ''}`);
  // The five checks stay on screen when the statistics cannot load: an unreachable recorder shows "Could not check" (CodeRabbit on #391).
  const checks = systemHealth(status, body, readAt || Date.now());
  const bad = checks.filter(c => c.light === 'problem').length;
  const unchecked = checks.filter(c => c.light === 'unknown').length;
  const healthCard = (
    <div className="card" role="status">
      <p className="small muted">{label('Health', 'Estado')}</p>
      <p className="health-summary"><Dot light={bad ? 'problem' : unchecked ? 'unknown' : 'ok'} /><strong>{bad ? countProblems(bad) : unchecked ? label('Not all checked', 'No todo revisado') : label('Everything working', 'Todo funciona')}</strong></p>
      <ul className="small health-list plain">{checks.map(c => <li key={c.key}><Dot light={c.light} /><span>{label(c.en, c.es)}<span className={`health-why ${c.light}`}>{label(...c.why)}</span></span></li>)}</ul>
      {readAt > 0 && <p className="small muted">{label('Checked', 'Revisado')} {time(readAt)}</p>}
    </div>
  );
  if (!statusDone) return <p className="small muted">{label('Loading…', 'Cargando…')}</p>;
  if (err) return <div className="data-usage">{healthCard}<p className="small">{label('Could not read the status.', 'No se pudo leer el estado.')}</p></div>;
  if (!s) return <p className="small muted">{label('Loading…', 'Cargando…')}</p>;
  const pace = (b: number) => hourlyPace(b, s.hour, readAt); // null when the Worker's newest hour is stale
  const show = (n: number | null) => n === null ? na : size(n);
  const totalHour = Object.values(s.feeds).reduce((a, f) => a + f.gzipBytes, 0);
  const total = pace(totalHour);
  const days = (readAt - s.startedAt) / 864e5;
  // Problems for the summary: a whole download failing, then each item that is not ok.
  const problems: { key: string; en: string; es: string; why: [string, string] }[] = [];
  const unknown: string[] = [];
  let receiving = 0;
  for (const src of RECORDED_SOURCES) {
    const b = s.checks[src.bundle];
    if (b && b !== 'ok' && !problems.some(p => p.key === src.bundle)) problems.push({ key: src.bundle, en: `${src.en}: whole download`, es: `${src.es}: descarga completa`, why: HEALTH_WORDS[b] });
    for (const it of src.items) {
      const l = itemLight(it.feeds, s.checks);
      if (l.light === 'problem') problems.push({ key: it.feeds.join(), en: `${src.en}: ${it.en}`, es: `${src.es}: ${it.es}`, why: HEALTH_WORDS[l.worst!] });
      else if (l.light === 'unknown') unknown.push(it.feeds.join());
      else receiving++;
    }
  }
  const items = RECORDED_SOURCES.reduce((n, src) => n + src.items.length, 0);
  // Green only when every item was checked and is coming in; an unchecked item is grey, never "everything" (CodeRabbit on #391).
  const sourcesLight: Light = s.checkedAt === null ? 'unknown' : problems.length ? 'problem' : unknown.length ? 'unknown' : 'ok';
  const summary = s.checkedAt === null ? label('Not checked yet', 'Aún no revisado')
    : problems.length ? countProblems(problems.length) : unknown.length ? label('Not all checked', 'No todo revisado') : label('Everything is coming in', 'Todo está llegando');
  return (
    <div className="data-usage">
      {healthCard}
      <div className="card">
        <p className="small muted">{label('Every source', 'Cada fuente')}</p>
        <p className="health-summary"><Dot light={sourcesLight} /><strong>{summary}</strong></p>
        <p className="small">{label(`${receiving} of ${items} kinds of data coming in`, `Llegan ${receiving} de ${items} tipos de datos`)}
          {unknown.length > 0 && label(` (${unknown.length} not checked yet)`, ` (${unknown.length} aún sin revisar)`)}</p>
        {problems.length > 0 && <ul className="small health-list">{problems.map(p => <li key={p.key}><Dot light="problem" /><span>{label(p.en, p.es)}<span className="health-why problem">{label(...p.why)}</span></span></li>)}</ul>}
        {s.flags.length > 0 && <>
          <p className="small muted">{label('Worth knowing', 'Para tener en cuenta')}</p>
          <ul className="small health-list">{s.flags.map(f => <li key={f}><Dot light="note" /><span>{label(...flagWords(f))}</span></li>)}</ul>
        </>}
        {s.checkedAt !== null && <p className="small muted">{label('Checked', 'Revisado')} {time(s.checkedAt)}</p>}
      </div>
      <div className="card">
        <p className="small muted">{label('Right now', 'Ahora mismo')}</p>
        <table className="small">
          <tbody>
            {NOW.map(([k, en, sp]) => {
              const r = s.records[k];
              const fresh = r !== undefined && isFresh(r.at, readAt); // each row carries its own save time; an old count is not "right now"
              return <tr key={k}><td>{label(en, sp)}<span className="muted high">{r && <>{label(fresh ? 'Saved' : 'Last saved', fresh ? 'Guardado' : 'Último guardado')} {when(r.at)}</>}</span></td><td><strong>{fresh ? r.records.toLocaleString(lang) : na}</strong></td></tr>;
            })}
          </tbody>
        </table>
      </div>
      <div className="card">
        <p className="small muted">{label('Storage reserved for saved data', 'Espacio reservado para datos guardados')}</p>
        <p className="total"><strong>{size(s.totalBytes)}</strong> {label(`in ${Math.floor(days)} days`, `en ${Math.floor(days)} días`)}</p>
        <table className="small">
          <tbody>
            <tr><td>{label('Per hour (now)', 'Por hora (ahora)')}</td><td>{show(total)}</td></tr>
            <tr><td>{label('Last 24 hours', 'Últimas 24 horas')}</td><td>{na}</td></tr>
            <tr><td>{label('Last 7 days', 'Últimos 7 días')}</td><td>{na}</td></tr>
            <tr><td>{label('Last 30 days', 'Últimos 30 días')}</td><td>{na}</td></tr>
            <tr><td>{label('Month, estimated', 'Mes, estimado')}</td><td>{show(total === null ? null : total * 24 * 30)}</td></tr>
          </tbody>
        </table>
      </div>
      {RECORDED_SOURCES.map(src => {
        const known = src.sizes.some(k => s.feeds[k]);
        const hour = pace(src.sizes.reduce((t, k) => t + (s.feeds[k]?.gzipBytes ?? 0), 0));
        const est = (k: number) => known && hour !== null ? size(hour * k) : na; // no save this hour, or a stale hour: unknown, not zero
        return (
          <div className="card" key={src.en}>
            <p className="source-title"><strong>{label(src.en, src.es)}</strong></p>
            <p className="small muted">{label(...src.owner)}</p>
            <ul className="small health-list">{src.items.map(it => {
              const l = itemLight(it.feeds, s.checks);
              const r = itemRecords(it.feeds, s.records);
              const word = l.light === 'unknown' ? label('Not checked yet', 'Aún no revisado') : label(...HEALTH_WORDS[l.worst ?? 'ok']);
              const fresh = r !== null && isFresh(r.at, readAt);
              return <li key={it.en}><Dot light={l.light} /><span className="health-item"><span>{label(it.en, it.es)}<span className={`health-why ${l.light}`}>{word}</span></span>
                <span className="health-count"><strong>{r ? r.records.toLocaleString(lang) : na}</strong><span className="muted">{r ? `${label(fresh ? 'Saved' : 'Last saved', fresh ? 'Guardado' : 'Último guardado')} ${when(r.at)}` : label('No count yet', 'Sin conteo aún')}</span></span></span></li>;
            })}</ul>
            {src.sizes.length > 0 ? <table className="small">
              <tbody>
                <tr><td>{label('Per hour (measured now)', 'Por hora (medido ahora)')}</td><td>{est(1)}</td></tr>
                <tr><td>{label('Per day (estimated)', 'Por día (estimado)')}</td><td>{est(24)}</td></tr>
                <tr><td>{label('Per week (estimated)', 'Por semana (estimado)')}</td><td>{est(24 * 7)}</td></tr>
                <tr><td>{label('Per month (estimated)', 'Por mes (estimado)')}</td><td>{est(24 * 30)}</td></tr>
                <tr><td>{label('Per year (estimated)', 'Por año (estimado)')}</td><td>{est(24 * 365)}</td></tr>
              </tbody>
            </table> : null}
            {src.sizeNote && <p className="small muted">{label(...src.sizeNote)}</p>}
          </div>
        );
      })}
      <div className="card">
        <p className="small muted">{label('Numbers are records in the newest save of each kind. Total saved per source over all time is not counted yet.', 'Los números son registros en el guardado más reciente de cada tipo. El total guardado por fuente desde el inicio aún no se cuenta.')}</p>
        <p className="small muted">{label('Not recorded: NYPD (no live feed), 511NY (needs a sign-up), MTA, NJ Turnpike, traffic cameras.', 'No se graba: NYPD (sin datos en vivo), 511NY (requiere registro), MTA, NJ Turnpike, cámaras de tráfico.')}</p>
        <p className="small muted">{label('Estimates assume every hour is like this one; rush hours are bigger, nights smaller.', 'Los estimados suponen que cada hora es como esta; las horas pico son mayores y las noches menores.')}</p>
      </div>
    </div>
  );
}
