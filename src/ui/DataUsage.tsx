import { useEffect, useState } from 'react';
import { strings, type Lang } from './i18n';
import { formatTime12, localYmd } from '../domain/time';
import { formatBytes as size, hourlyPace, isFresh, parseCollection, type CollectionStats } from '../domain/collectionStats';
import { flagWords, HEALTH_WORDS, itemLight, itemRecords, RECORDED_SOURCES, shownFlags, type Light } from '../domain/recordedSources';
import { systemHealth } from '../domain/systemHealth';
import { LIVE_ANSWERED_AT_HEADER } from '../domain/serverClock';
import { clockSample, noteServerClock, serverNow } from '../data/appClock';

// Settings → "See everything we record". Every source and every kind of data saved from it, each with a light from the
// Worker's own feed check (Jeff, Dec 3, 2026). Counts and sizes come only from the Worker's public /v1/collection;
// numbers the Worker does not keep yet show N/A (Spanish N/D), never a guess.

const REQUEST_TIMEOUT_MS = 12_000;
const Dot = ({ light }: { light: Light | 'note' }) => <span className={`health-dot ${light}`} aria-hidden="true" />;

export function DataUsage({ api, lang, tz }: { api: string; lang: Lang; tz: string }) {
  const [attempt, setAttempt] = useState(0);
  const [s, setS] = useState<CollectionStats | null>(null);
  const [readAt, setReadAt] = useState(0); // when the answer arrived, on the Worker's clock: every pace and age is measured from it, not from later renders
  const [err, setErr] = useState(false);
  const [body, setBody] = useState<unknown>(null); // the raw /v1/collection answer, for the five checks
  const [status, setStatus] = useState<unknown>(null); // /v1/status; stays null when it fails, so its checks say "Could not check"
  const [statusDone, setStatusDone] = useState(false); // a request still in flight is not "Could not check" (Neon on #391)
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    // A new address or retry starts clean so neither request can show a previous answer.
    setS(null); setErr(false); setBody(null); setStatus(null); setStatusDone(false); setReadAt(0);
    const read = async (path: string) => {
      const sentAt = clockSample();
      const response = await fetch(api + path, { cache: 'no-store', signal: controller.signal });
      noteServerClock(response.headers.get(LIVE_ANSWERED_AT_HEADER), sentAt); // before the body, so a slow body is not a slow phone clock
      return response.ok ? response.json() : null;
    };
    const statusRequest = read('/v1/status').then(d => { if (live) setStatus(d); }).catch(() => {})
      .finally(() => { if (live) setStatusDone(true); });
    const collectionRequest = read('/v1/collection').then(d => {
      const parsed = parseCollection(d);
      if (!live) return;
      setReadAt(serverNow(Date.now())); setBody(d); // the five checks read the raw answer even when the statistics cannot (CodeRabbit on #391)
      if (parsed) setS(parsed); else setErr(true);
    }).catch(() => { if (live) { setReadAt(serverNow(Date.now())); setErr(true); } });
    void Promise.all([statusRequest, collectionRequest]).finally(() => clearTimeout(deadline));
    return () => {
      live = false;
      clearTimeout(deadline);
      controller.abort();
    };
  }, [api, attempt]);
  const copy = strings[lang].dataUsage;
  const { na } = copy;
  const label = (en: string, es: string) => lang === 'es' ? es : en;
  const time = (t: number) => formatTime12(t, tz, lang);
  // A save from an earlier day names its date, so "4:00 AM" two days ago never reads as today (Neon on #391).
  const when = (t: number) => readAt && localYmd(t, tz) !== localYmd(readAt, tz)
    ? `${new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', { timeZone: tz, month: 'short', day: 'numeric' }).format(t)}, ${time(t)}` : time(t);
  // The five checks stay on screen when the statistics cannot load: an unreachable recorder shows "Could not check" (CodeRabbit on #391).
  const checks = systemHealth(status, body, readAt || serverNow(Date.now()));
  const bad = checks.filter(c => c.light === 'problem').length;
  const unchecked = checks.filter(c => c.light === 'unknown').length;
  const healthCard = (
    <div className="card" role="status">
      <p className="small muted">{copy.health}</p>
      <p className="health-summary"><Dot light={bad ? 'problem' : unchecked ? 'unknown' : 'ok'} /><strong>{bad ? copy.problems(bad) : unchecked ? copy.notAllChecked : copy.everythingWorking}</strong></p>
      <ul className="small health-list plain">{checks.map(c => <li key={c.key}><Dot light={c.light} /><span>{label(c.en, c.es)}<span className={`health-why ${c.light}`}>{label(...c.why)}</span></span></li>)}</ul>
      {readAt > 0 && <p className="small muted">{copy.checked} {time(readAt)}</p>}
    </div>
  );
  if (!statusDone) return <p className="small muted">{copy.loading}</p>;
  const retry = <button type="button" onClick={() => setAttempt(n => n + 1)}>{strings[lang].retry}</button>;
  if (err) return <div className="data-usage">
    {healthCard}<p className="small" role="alert">{copy.statusError}</p>{retry}
  </div>;
  if (!s) return <p className="small muted">{copy.loading}</p>;
  const pace = (b: number) => hourlyPace(b, s.hour, readAt); // null when the Worker's newest hour is stale
  const show = (n: number | null) => n === null ? na : size(n);
  const totalHour = Object.values(s.feeds).reduce((a, f) => a + f.gzipBytes, 0);
  const total = pace(totalHour);
  const days = (readAt - s.startedAt) / 864e5;
  // The Worker counts to the nearest hour, so only a start later than that is a count still filling up. While one period
  // is filling up, a longer one would only repeat its number, so it is left out until the shorter one is whole.
  const periods = (s.saved ? [[copy.lastDay, s.saved.day, 1], [copy.lastWeek, s.saved.week, 7], [copy.lastMonth, s.saved.month, 30]] as const : [])
    .map(([title, span, length]) => ({ title, ...span, filling: readAt - span.since < length * 864e5 - 36e5 }))
    .filter((_, i, all) => i === 0 || !all[i - 1]?.filling);
  const perDay = periods[0] && !periods[0].filling ? periods[0].bytes : total === null ? null : total * 24; // a whole day is steadier than this hour's pace
  // Problems for the summary: a whole download failing, then each item that is not ok.
  const problems: { key: string; en: string; es: string; why: [string, string] }[] = [];
  const unknown: string[] = [];
  let receiving = 0;
  for (const src of RECORDED_SOURCES) {
    const b = s.checks[src.bundle];
    if (b && b !== 'ok' && !problems.some(p => p.key === src.bundle)) problems.push({ key: src.bundle, en: strings.en.dataUsage.wholeDownload(src.en), es: strings.es.dataUsage.wholeDownload(src.es), why: HEALTH_WORDS[b] });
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
  const summary = s.checkedAt === null ? copy.notCheckedYet
    : problems.length ? copy.problems(problems.length) : unknown.length ? copy.notAllChecked : copy.comingIn;
  return (
    <div className="data-usage">
      {healthCard}
      {status === null && retry}
      <div className="card">
        <p className="small muted">{copy.everySource}</p>
        <p className="health-summary"><Dot light={sourcesLight} /><strong>{summary}</strong></p>
        <p className="small">{copy.receiving(receiving, items)}
          {unknown.length > 0 && copy.unchecked(unknown.length)}</p>
        {problems.length > 0 && <ul className="small health-list">{problems.map(p => <li key={p.key}><Dot light="problem" /><span>{label(p.en, p.es)}<span className="health-why problem">{label(...p.why)}</span></span></li>)}</ul>}
        {shownFlags(s.flags).length > 0 && <>
          <p className="small muted">{copy.worthKnowing}</p>
          <ul className="small health-list">{shownFlags(s.flags).map(f => <li key={f}><Dot light="note" /><span>{label(...flagWords(f))}</span></li>)}</ul>
        </>}
        {s.checkedAt !== null && <p className="small muted">{copy.checked} {time(s.checkedAt)}</p>}
      </div>
      <div className="card">
        <p className="small muted">{copy.rightNow}</p>
        <table className="small">
          <tbody>
            {Object.entries(copy.latest).map(([k, title]) => {
              const r = s.records[k];
              const fresh = r !== undefined && isFresh(r.at, readAt); // each row carries its own save time; an old count is not "right now"
              return <tr key={k}><td>{title}<span className="muted high">{r && <>{fresh ? copy.saved : copy.lastSaved} {when(r.at)}</>}</span></td><td><strong>{fresh ? r.records.toLocaleString(lang) : na}</strong></td></tr>;
            })}
          </tbody>
        </table>
      </div>
      <div className="card">
        <p className="small muted">{copy.storage}</p>
        <p className="total"><strong>{size(s.totalBytes)}</strong> {copy.days(Math.floor(days))}</p>
        <table className="small">
          <tbody>
            <tr><td>{copy.nowPerHour}</td><td>{show(total)}</td></tr>
            {periods.map(p => <tr key={p.title}><td>{p.title}{p.filling && <span className="muted high">{copy.countedSince(when(p.since))}</span>}</td><td>{size(p.bytes)}</td></tr>)}
            <tr><td>{copy.monthEstimate}</td><td>{show(perDay === null ? null : perDay * 30)}</td></tr>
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
              const word = l.light === 'unknown' ? copy.notCheckedYet : label(...HEALTH_WORDS[l.worst ?? 'ok']);
              const fresh = r !== null && isFresh(r.at, readAt);
              return <li key={it.en}><Dot light={l.light} /><span className="health-item"><span>{label(it.en, it.es)}<span className={`health-why ${l.light}`}>{word}</span></span>
                <span className="health-count"><strong>{r ? r.records.toLocaleString(lang) : na}</strong><span className="muted">{r ? `${fresh ? copy.saved : copy.lastSaved} ${when(r.at)}` : copy.noCount}</span></span></span></li>;
            })}</ul>
            {src.sizes.length > 0 ? <table className="small">
              <tbody>
                <tr><td>{copy.perHour}</td><td>{est(1)}</td></tr>
                <tr><td>{copy.perDay}</td><td>{est(24)}</td></tr>
                <tr><td>{copy.perWeek}</td><td>{est(24 * 7)}</td></tr>
                <tr><td>{copy.perMonth}</td><td>{est(24 * 30)}</td></tr>
                <tr><td>{copy.perYear}</td><td>{est(24 * 365)}</td></tr>
              </tbody>
            </table> : null}
            {src.sizeNote && <p className="small muted">{label(...src.sizeNote)}</p>}
          </div>
        );
      })}
      <div className="card">
        <p className="small muted">{copy.countNote}</p>
        <p className="small muted">{copy.notRecorded}</p>
        <p className="small muted">{copy.estimateNote}</p>
      </div>
    </div>
  );
}
