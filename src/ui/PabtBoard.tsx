import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { loadPabtBoard } from '../data/pabtBoard';
import { firstConfirmedOffset, onServerClockChange, serverOffset, serverOffsetConfirmed } from '../data/appClock';
import { parseLaneGate } from '../domain/gate';
import { PABT_TIME_ZONE, boardSavedAt, countdownTime, pinBoardOffset, stillUpcoming, type PabtBoardData, type PabtBoardRow } from '../domain/pabtBoard';
import { routeNumber } from '../domain/routeDisplay';
import { formatTime12, localYmd } from '../domain/time';
import { GateGuide } from './GateGuide';
import type { Lang, Strings } from './i18n';

const PAGE_SIZE = 40;
const POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;
const STALE_SECONDS = 180;
const isVisible = () => document.visibilityState !== 'hidden';

// receivedAt (performance clock) pauses while a phone sleeps; receivedWall (Date) keeps counting, so the age uses the larger.
// receivedOffset is the app clock's confirmed correction when the board arrived, so its saved time stays put if the
// correction changes later; undefined when none was confirmed yet, until the first one learned is pinned to it (Neon and
// CodeRabbit reviews of #463).
type ReceivedBoard = PabtBoardData & { receivedAt: number; receivedWall: number; receivedOffset: number | undefined };

function usePabtBoard(api: string | undefined) {
  const [result, setResult] = useState<{ api: string; board: ReceivedBoard | null; refreshFailed: boolean }>();
  useEffect(() => {
    if (!api) return;
    const source = api;
    let active: AbortController | undefined;
    let interval: ReturnType<typeof setInterval>;
    let timeout: ReturnType<typeof setTimeout>;
    const pin = (board: ReceivedBoard | null) => board && pinBoardOffset(board, firstConfirmedOffset());
    const failed = () => setResult(previous => ({
      api: source, board: previous?.api === source ? pin(previous.board) : null, refreshFailed: true,
    }));
    // A board that arrived before the app clock was confirmed takes the first correction confirmed after it, pinned on the
    // next clock notice or failed refresh; until then the current correction is that same one unless a notice follows.
    const stopClock = onServerClockChange(() => setResult(previous => {
      const board = previous?.api === source ? pin(previous.board) : undefined;
      return previous && board && board !== previous.board ? { ...previous, board } : previous;
    }));
    async function poll() {
      if (active || !isVisible()) return;
      const request = new AbortController();
      active = request;
      const deadline = setTimeout(() => {
        if (active !== request || !isVisible()) return;
        active = undefined;
        request.abort();
        failed();
      }, REQUEST_TIMEOUT_MS);
      timeout = deadline;
      try {
        const board = await loadPabtBoard(source, request.signal);
        if (active !== request || !isVisible()) return;
        if (board) setResult({ api: source, board: { ...board, receivedAt: performance.now(), receivedWall: Date.now(), receivedOffset: serverOffsetConfirmed() ? serverOffset() : undefined }, refreshFailed: false });
        else failed();
      } catch {
        if (active === request && isVisible()) failed();
      } finally {
        clearTimeout(deadline);
        if (active === request) active = undefined;
      }
    }
    function halt() {
      clearInterval(interval);
      clearTimeout(timeout);
      active?.abort();
      active = undefined;
    }
    function syncVisibility() {
      halt();
      if (!isVisible()) return;
      void poll();
      interval = setInterval(() => void poll(), POLL_MS);
    }
    document.addEventListener('visibilitychange', syncVisibility);
    syncVisibility();
    return () => { halt(); stopClock(); document.removeEventListener('visibilitychange', syncVisibility); };
  }, [api]);
  if (!api) return { board: null, refreshFailed: false };
  return result?.api === api ? result : { board: undefined, refreshFailed: false };
}

function BoardSource({ board, refreshFailed, t }: { board: ReceivedBoard; refreshFailed: boolean; t: Strings }) {
  const [tick, setTick] = useState(() => performance.now());
  const { ageSeconds, receivedAt, receivedWall } = board;
  const elapsed = (now: number) => Math.max(0, now - receivedAt, Date.now() - receivedWall);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      clearTimeout(timer);
      if (!isVisible()) return;
      const now = performance.now();
      setTick(now);
      const ageMs = ageSeconds * 1000 + elapsed(now);
      // Match the displayed age's precision and wake at 181 seconds even between minute labels.
      const step = ageMs < 60_000 ? 1000 : 60_000;
      const untilStale = (STALE_SECONDS + 1) * 1000 - ageMs;
      const wait = step - ageMs % step;
      timer = setTimeout(update, Math.ceil(untilStale > 0 ? Math.min(wait, untilStale) : wait));
    }
    document.addEventListener('visibilitychange', update);
    update();
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [ageSeconds, receivedAt, receivedWall]);
  const age = ageSeconds + Math.floor(elapsed(tick) / 1000);
  const label = t.gateReceiptAge(age * 1000);
  return <>
    <p className="muted pabt-source">{t.pabtBoard.source(label)}{age >= 60 && <> · {t.gateLatencyNotice}</>}</p>
    {refreshFailed && <p className="muted pabt-source">{t.pabtBoard.refreshFailed(label)}</p>}
    {age > STALE_SECONDS && <p className="warn pabt-warning">{t.pabtBoard.stale(label)}</p>}
    {board.truncated && <p className="muted pabt-source">{t.pabtBoard.partial}</p>}
  </>;
}

function boardTime(at: number, lang: Lang): string {
  return formatTime12(at, PABT_TIME_ZONE, lang);
}

function RowStatus({ row, savedAt, t, lang }: { row: PabtBoardRow; savedAt: number; t: Strings; lang: Lang }) {
  const b = t.pabtBoard, status = row.status;
  switch (status.kind) {
    case 'boarding': return <span className="ontime ontime-on-time">{b.boarding}</span>;
    case 'in': {
      const at = countdownTime(status.minutes, savedAt);
      return at === undefined ? null : <span>{b.expected(boardTime(at, lang))}</span>;
    }
    case 'at': return status.at === Math.floor(row.scheduledAt / 60_000) * 60_000
      ? <span>{t.onTime.label}</span>
      : <span className="ontime ontime-late">{b.expected(boardTime(status.at, lang))}</span>;
    // NJ Transit's own words, in English: the common one is translated, any other is marked as English for screen readers.
    case 'other': return !status.text ? null : /^awaiting update$/i.test(status.text.trim())
      ? <span>{b.awaitingUpdate}</span> : <span lang="en">{status.text}</span>;
  }
}

export function PabtBoard({ api, myRoutes, now, t, lang, onGuide }: {
  api: string | undefined; myRoutes: ReadonlySet<string>; now: number; t: Strings; lang: Lang; onGuide: () => void;
}) {
  const b = t.pabtBoard;
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  const { board, refreshFailed } = usePabtBoard(api);
  const [scope, setScope] = useState<'mine' | 'all'>();
  const myBuses = scope === undefined ? myRoutes.size > 0 : scope === 'mine';
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const nextRow = useRef<number | undefined>(undefined);
  const query = search.trim().toLowerCase();
  const savedAt = board ? boardSavedAt(board.receivedWall, board.ageSeconds, board.receivedOffset, serverOffset()) : 0;
  const upcoming = board?.rows.filter(row => stillUpcoming(row, now, savedAt)) ?? [];
  const matches = upcoming.filter(row => (!myBuses || myRoutes.has(routeNumber(row.route.toUpperCase())))
    && (!query || `${row.route} ${row.destination}`.toLowerCase().includes(query)));
  const today = localYmd(now, PABT_TIME_ZONE);
  const date = useMemo(() => new Intl.DateTimeFormat(lang === 'es' ? 'es-US' : 'en-US', {
    timeZone: PABT_TIME_ZONE, month: 'numeric', day: 'numeric',
  }), [lang]);

  return <>
    <section className="card dash-panel pabt-board" aria-labelledby={titleId}>
      <h1 ref={title} id={titleId} tabIndex={-1} className="dash-title">{b.title}</h1>
      {board && <BoardSource board={board} refreshFailed={refreshFailed} t={t} />}
      <div className="pabt-filters" role="group" aria-label={b.filter}>
        <button type="button" className="chip" aria-pressed={myBuses}
          onClick={() => { setScope('mine'); setLimit(PAGE_SIZE); }}>{b.mine}</button>
        <button type="button" className="chip" aria-pressed={!myBuses}
          onClick={() => { setScope('all'); setLimit(PAGE_SIZE); }}>{b.all}</button>
      </div>
      <input type="search" className="search" aria-label={b.search} placeholder={b.search} value={search}
        onChange={event => { setSearch(event.target.value); setLimit(PAGE_SIZE); }} />
      <div role="status">
        {board === undefined && <p className="muted">{b.loading}</p>}
        {board === null && <p>{b.unavailable}</p>}
        {board && !matches.length && <p className="muted">{myBuses && !myRoutes.size ? b.noSavedRoutes : b.noMatches}</p>}
      </div>
      {matches.length > 0 && <ul className="pabt-rows" role="list">
        {matches.slice(0, limit).map((row, index) => <li
          key={`${row.scheduledAt}|${row.route}|${row.destination}|${index}`}
          tabIndex={-1} ref={element => {
            if (element && nextRow.current === index) {
              nextRow.current = undefined;
              element.focus();
            }
          }}>
          <div className="pabt-trip">
            <div className="pabt-destination"><strong className="pabt-route">{row.route}</strong> <strong>{row.destination || b.destinationUnknown}</strong></div>
            {/* The scheduled time and what NJ Transit expects share one line (owner, Dec 23, 2026: no wasted space). */}
            <div className="pabt-when">
            <div className="pabt-time muted">
              <span className="sr-only">{b.scheduled} </span>
              <time dateTime={new Date(row.scheduledAt).toISOString()}>{boardTime(row.scheduledAt, lang)}</time>
              {localYmd(row.scheduledAt, PABT_TIME_ZONE) !== today && <> · {date.format(row.scheduledAt)}</>}
            </div>
            <div className="pabt-status"><RowStatus row={row} savedAt={savedAt} t={t} lang={lang} /></div>
            </div>
          </div>
          {/* NJ Transit writes gate and door as "212_1": show "Gate 212" with "Door 1" under it, never the raw code. */}
          {/* A value that is not a gate number (the board sometimes sends ".."), is shown as no gate yet. */}
          {(() => {
            const lane = parseLaneGate(row.gate);
            return <span className={lane ? 'pabt-gate' : 'pabt-gate-unknown muted'}>{!lane ? b.gateUnknown
              : lane.door ? <>{b.gate(lane.gate)} <span className="pabt-door">{b.door(lane.door)}</span></> : b.gate(lane.gate)}</span>;
          })()}
        </li>)}
      </ul>}
      {matches.length > limit && <button type="button" className="pabt-more" onClick={() => {
        nextRow.current = limit;
        setLimit(limit + PAGE_SIZE);
      }}>{b.more}</button>}
    </section>
    <details className="pabt-guide">
      <summary className="card dash-panel">{b.guide}</summary>
      <GateGuide t={t} anyGate={upcoming.some(row => row.gate !== null)} onGuide={onGuide} />
    </details>
  </>;
}
