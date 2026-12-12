import { parsePabtBoard, type PabtBoardData } from '../domain/pabtBoard';

export async function loadPabtBoard(api: string, signal: AbortSignal): Promise<PabtBoardData | null> {
  const response = await fetch(new URL('/v1/pabt-gates', api), {
    signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
  });
  if (!response.ok) throw new Error(`Port Authority board request returned HTTP ${response.status}`);
  return parsePabtBoard(await response.json());
}
