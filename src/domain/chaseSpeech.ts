export type ChaseMargin = { minutes: number; kind: 'catch' | 'tight' | 'late' };
type Cue = 'start' | 'margin' | 'lost' | 'returned' | 'bus';
type Memory = { previous?: ChaseMargin; said?: ChaseMargin; at: number; pending?: 'margin' | 'returned'; bus?: readonly string[] };

/** The spoken change is measured from the last announcement, so small updates can add up.
 * `bus` is news about the bus itself (passed, skipped, there now, cancelled, not reporting). It is said at once, whether or
 * not a number was showing, and once each until a number has been said again. */
export function chaseSpeech(previous: Memory | undefined, margin: ChaseMargin | undefined, now: number, bus?: string): {
  memory?: Memory; cue?: Cue;
} {
  if (bus) {
    const heard = previous?.bus ?? [];
    return previous && heard.includes(bus) ? { memory: { ...previous, previous: undefined } }
      : { cue: 'bus', memory: { said: previous?.said, at: now, bus: [...heard, bus] } };
  }
  const announce = (cue: Cue) => ({ cue, memory: { previous: margin, said: margin, at: now } });
  if (!previous) return margin ? announce('start') : {};
  // GPS that comes and goes: say it is lost once, until its return has been said.
  if (!margin && previous.previous && previous.pending !== 'returned') {
    return { cue: 'lost', memory: { previous: margin, said: previous.said, at: now, bus: previous.bus } };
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
