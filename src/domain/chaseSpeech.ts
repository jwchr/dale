export type ChaseMargin = { minutes: number; kind: 'catch' | 'tight' | 'late' };
type Cue = 'start' | 'margin' | 'lost' | 'returned';
type Memory = { previous?: ChaseMargin; said?: ChaseMargin; at: number; pending?: 'margin' | 'returned' };

/** The spoken change is measured from the last announcement, so small updates can add up. */
export function chaseSpeech(previous: Memory | undefined, margin: ChaseMargin | undefined, now: number): {
  memory?: Memory; cue?: Cue;
} {
  const announce = (cue: Cue) => ({ cue, memory: { previous: margin, said: margin, at: now } });
  if (!previous) return margin ? announce('start') : {};
  // GPS that comes and goes: say it is lost once, until its return has been said.
  if (!margin && previous.previous && previous.pending !== 'returned') {
    return { cue: 'lost', memory: { previous: margin, said: previous.said, at: now } };
  }
  if (margin?.kind === 'late' && previous.previous?.kind !== 'late' && previous.said?.kind !== 'late') {
    return announce(!previous.previous || previous.pending === 'returned' ? 'returned' : 'margin');
  }

  const pending = !margin ? undefined : !previous.previous || previous.pending === 'returned' ? 'returned'
    : margin.kind === 'tight' && (previous.previous.kind !== 'tight' || previous.pending === 'margin') ? 'margin' : undefined;
  const signed = ({ minutes, kind }: ChaseMargin) => kind === 'late' ? -minutes : minutes;
  if (margin && now - previous.at >= 30_000) {
    if (pending) return announce(pending);
    if (previous.said && Math.abs(signed(margin) - signed(previous.said)) >= 2) return announce('margin');
  }
  return { memory: { ...previous, previous: margin, pending } };
}
