/** A small NJ Transit bus from the side (colors only, D116), for the buses that are not the rider's: the same picture on the map and
 *  in the words under it, so no one takes a moving bus for a stop (Jeff, Dec 28, 2026: "what is this white circle that is moving?"). */
import { useEffect, useRef } from 'react';
import { BUS_PICTURE_PX, drawBusPicture } from './busPicture';

export const SMALL_BUS = { width: 26, height: 17 };
/** Color, left, top, width, height. */
const PARTS: readonly (readonly [string, number, number, number, number])[] = [
  ['#0b2545', 0, 0, 26, 14.5], ['#ffffff', 1.2, 1.2, 23.6, 12], ['#12161c', 2.4, 2.6, 21.4, 4.4],
  ['#ffffff', 7.2, 2.6, 0.9, 4.4], ['#ffffff', 12.4, 2.6, 0.9, 4.4], ['#ffffff', 17.6, 2.6, 0.9, 4.4],
  ['#f47b20', 1.2, 8.2, 23.6, 1.3], ['#b5338a', 1.2, 9.5, 23.6, 1.3], ['#0a3d91', 1.2, 10.8, 23.6, 1.3],
];
const WHEELS = [6.5, 19.5], WHEEL = { color: '#1b1f26', y: 14, r: 2.6 };

export function drawSmallBus(c: Pick<CanvasRenderingContext2D, 'fillStyle' | 'fillRect' | 'beginPath' | 'arc' | 'fill' | 'scale'>, ratio: number) {
  c.scale(ratio, ratio);
  for (const [color, x, y, w, h] of PARTS) { c.fillStyle = color; c.fillRect(x, y, w, h); }
  c.fillStyle = WHEEL.color;
  for (const x of WHEELS) { c.beginPath(); c.arc(x, WHEEL.y, WHEEL.r, 0, Math.PI * 2); c.fill(); }
}
export function SmallBus({ className = '' }: { className?: string }) {
  return <svg className={`small-bus ${className}`.trim()} width={SMALL_BUS.width} height={SMALL_BUS.height} viewBox={`0 0 ${SMALL_BUS.width} ${SMALL_BUS.height}`} aria-hidden="true" focusable="false">
    {PARTS.map(([color, x, y, w, h], i) => <rect key={i} fill={color} x={x} y={y} width={w} height={h} />)}
    {WHEELS.map(x => <circle key={x} fill={WHEEL.color} cx={x} cy={WHEEL.y} r={WHEEL.r} />)}
  </svg>;
}
/** The rider's own bus as the map draws it, small, for a map's key. `quiet`: its GPS went quiet, so it is gray there too. */
export function BusPictureKey({ quiet = false, className = '' }: { quiet?: boolean; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => { const c = canvas.current?.getContext('2d'); if (c) drawBusPicture(c, 62, 52, quiet, 2); }, [quiet]);
  return <canvas ref={canvas} className={`bus-picture-key ${className}`.trim()} width={BUS_PICTURE_PX * 2} height={BUS_PICTURE_PX * 2} aria-hidden="true" />;
}
