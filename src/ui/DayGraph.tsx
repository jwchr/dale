import { useState, type PointerEvent } from 'react';
import { SLOT_MINUTES, SLOTS, type CrossingId, type Guess } from '../domain/crossingForecast';

/** `closed` is a crossing that is shut right now: it has no line today and its reading says so. */
export interface DayLine { id: CrossingId; name: string; slots: readonly (Guess | null)[]; closed?: boolean }
interface Words { min: string; pick: string; earlier: string; later: string; between: (low: number, high: number) => string; none: string; closed: string }

/** A step for the minutes scale that leaves two to four lines. */
const scaleStep = (most: number) => [5, 10, 20, 30, 60].find(step => most / step <= 4) ?? 120;

/** Two crossings' likely minutes through one day, in 5-minute steps. Slide along it, tap it or use the arrows to read any time (D131). */
export function DayGraph({ lines, first, start, clock, words }: { lines: readonly DayLine[]; first: number; start: number; clock: (minute: number, short?: boolean) => string; words: Words }) {
  // A picked time stays when the day or the crossing changes, to compare one time across days.
  const [picked, setPicked] = useState<number>();
  const last = SLOTS - 1, span = last - first, at = Math.min(last, Math.max(first, picked ?? start));
  const most = Math.max(1, ...lines.flatMap(({ slots }) => slots.slice(first).flatMap(slot => slot ? [slot[2]] : [])));
  const step = scaleStep(most), top = step * Math.ceil(most / step);
  const x = (slot: number) => (slot - first) / span * 100, y = (minutes: number) => 100 - minutes / top * 100;
  /** Runs of known slots, so a gap in what is saved stays a gap. */
  const runs = (slots: DayLine['slots']) => {
    const found: number[][] = [];
    for (let slot = first; slot <= last; slot++) if (slots[slot]) { if (slot > first && slots[slot - 1]) found.at(-1)!.push(slot); else found.push([slot]); }
    return found;
  };
  const path = (points: [number, number][]) => points.map(([px, py], index) => `${index ? 'L' : 'M'}${px.toFixed(2)} ${py.toFixed(2)}`).join('');
  const hours = span / (60 / SLOT_MINUTES), every = (hours > 12 ? 3 : hours > 5 ? 2 : 1) * 60 / SLOT_MINUTES;
  const ticks = Array.from({ length: SLOTS / every }, (_, index) => index * every).filter(slot => x(slot) >= 3 && x(slot) <= 97);
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    setPicked(first + Math.round(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * span));
  };
  const said = lines.map(({ name, slots, closed }) => {
    const guess = slots[at];
    return `${name}: ${guess ? `${guess[1]} ${words.min}${guess[0] < guess[2] ? `, ${words.between(guess[0], guess[2])}` : ''}` : closed ? words.closed : words.none}`;
  }).join('. ');
  return <div className="car-graph">
    <div className="car-pick">
      <button type="button" aria-label={words.earlier} disabled={at === first} onClick={() => setPicked(at - 1)}><span aria-hidden="true">‹</span></button>
      <strong className="car-picked">{clock(at * SLOT_MINUTES)}</strong>
      <button type="button" aria-label={words.later} disabled={at === last} onClick={() => setPicked(at + 1)}><span aria-hidden="true">›</span></button>
    </div>
    <div className="car-reads">{lines.map(({ id, name, slots, closed }, index) => {
      const guess = slots[at];
      return <div key={id} data-line={index}><span className="car-key"><i aria-hidden="true" />{name}</span>
        {guess ? <><strong className="car-min">{guess[1]}<small> {words.min}</small></strong>
          <span className="small muted">{guess[0] < guess[2] ? words.between(guess[0], guess[2]) : ' '}</span></> : closed ? <strong className="car-none">{words.closed}</strong> : <span className="small muted">{words.none}</span>}</div>;
    })}</div>
    <div className="car-plot">
      <div className="car-scale" aria-hidden="true">{Array.from({ length: top / step + 1 }, (_, index) => index * step).map(minutes => <span key={minutes} style={{ insetBlockStart: `${y(minutes)}%` }}>{minutes}</span>)}</div>
      {/* The slider under the graph is the control for a keyboard or a screen reader. A phone's own slider ignores a tap away from its thumb. */}
      <div className="car-area" onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); point(event); }} onPointerMove={event => { if (event.buttons || event.pointerType === 'mouse') point(event); }}>
        <input type="range" min={first} max={last} step={1} value={at} aria-label={words.pick} aria-valuetext={`${clock(at * SLOT_MINUTES)}. ${said}`} onChange={event => setPicked(Number(event.target.value))} />
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {Array.from({ length: top / step + 1 }, (_, index) => <line key={index} className="car-grid" x1="0" x2="100" y1={y(index * step)} y2={y(index * step)} />)}
          {lines.map(({ id, slots }, index) => <g key={id} data-line={index}>{runs(slots).map(run => <path key={run[0]} className="car-band"
            d={`${path([...run.map((slot): [number, number] => [x(slot), y(slots[slot]![2])]), ...[...run].reverse().map((slot): [number, number] => [x(slot), y(slots[slot]![0])])])}Z`} />)}</g>)}
          {lines.map(({ id, slots }, index) => <g key={id} data-line={index}>{runs(slots).map(run => <path key={run[0]} className="car-line" d={path(run.map(slot => [x(slot), y(slots[slot]![1])]))} />)}</g>)}
          <line className="car-cross" x1={x(at)} x2={x(at)} y1="0" y2="100" />
        </svg>
        {lines.map(({ id, slots }, index) => slots[at] && <i key={id} className="car-dot" data-line={index} style={{ insetInlineStart: `${x(at)}%`, insetBlockStart: `${y(slots[at][1])}%` }} />)}
      </div>
      <span className="car-unit" aria-hidden="true">{words.min}</span>
      <div className="car-times" aria-hidden="true">{ticks.map(slot => <span key={slot} style={{ insetInlineStart: `${x(slot)}%` }}>{clock(slot * SLOT_MINUTES, true)}</span>)}</div>
    </div>
  </div>;
}
