import { useEffect, useState } from 'react';
import { loadPabtBoard } from '../data/pabtBoard';
import { firstConfirmedOffset, onServerClockChange, serverOffset, serverOffsetConfirmed } from '../data/appClock';
import { pinBoardOffset, type PabtBoardData } from '../domain/pabtBoard';

const POLL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 12_000;
export const isVisible = () => document.visibilityState !== 'hidden';

// receivedAt (performance clock) pauses while a phone sleeps; receivedWall (Date) keeps counting, so the age uses the larger.
// receivedOffset is the app clock's confirmed correction when the board arrived, so its saved time stays put if the
// correction changes later; undefined when none was confirmed yet, until the first one learned is pinned to it (Neon and
// CodeRabbit reviews of #463).
export type ReceivedBoard = PabtBoardData & { receivedAt: number; receivedWall: number; receivedOffset: number | undefined };

/** The Port Authority board, read every 30 seconds while the page is shown. One copy for the gates page and a trip page. */
export function usePabtBoard(api: string | undefined) {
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
