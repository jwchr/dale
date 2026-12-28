/** The rider's bus on the map, drawn as an NJ Transit bus (Jeff, Dec 28, 2026: "the icon of the bus should be an actual NJ
 *  Transit bus"): white body, black windows, orange, purple and blue stripes. Colors only, no logo or lettering (D116).
 *  Drawn in three dimensions for the map's own tilt, and turned the way the bus is heading. */
const LENGTH = 11.5, WIDTH = 3.7, HEIGHT = 4.3, FLOOR = 0.45;
/** The picture's width and height on screen, in CSS pixels, with room for the bus at any angle. */
export const BUS_PICTURE_PX = 92;
const UNIT = 6.6;
const LIVE = { body: '#ffffff', roof: '#eef1f5', unit: '#c3cad4', glass: '#12161c', edge: '#0b2545', stripes: ['#f47b20', '#b5338a', '#0a3d91'], sign: '#ffb02e', head: '#fff3c4', tail: '#e0242b', tire: '#1b1f26' };
/** A bus whose GPS went quiet: the same shape in grays, so it never looks live. */
const QUIET: typeof LIVE = { body: '#d5d9df', roof: '#c6cbd2', unit: '#adb3bc', glass: '#59616d', edge: '#4b5563', stripes: ['#9ca3af', '#868d98', '#6b7280'], sign: '#9ca3af', head: '#c6cbd2', tail: '#868d98', tire: '#4b5563' };

type Draw = Pick<CanvasRenderingContext2D, 'setTransform' | 'fillRect' | 'strokeRect' | 'clearRect' | 'beginPath' | 'arc' | 'ellipse' | 'fill' | 'fillStyle' | 'strokeStyle' | 'lineWidth'>;

/** `heading`: degrees clockwise from straight up the screen. `pitch`: how far the map leans, in degrees from straight down. */
export function drawBusPicture(c: Draw, heading: number, pitch: number, quiet: boolean, ratio: number) {
  const paint = quiet ? QUIET : LIVE, turn = heading * Math.PI / 180, lean = pitch * Math.PI / 180;
  const sin = Math.sin(turn), cos = Math.cos(turn), flat = Math.cos(lean), rise = Math.sin(lean), k = UNIT * ratio, mid = BUS_PICTURE_PX * ratio / 2;
  /** Along the bus, across it (right is positive) and up, to the screen. The middle of the bus sits on its place. */
  const x = (a: number, r: number) => a * sin + r * cos, y = (a: number, r: number, z: number) => -((a * cos - r * sin) * flat + (z - HEIGHT / 3) * rise);
  /** Draw on one flat face: `u` runs along (a, r) from its first corner, and the second axis runs up, or across for the roof. */
  const face = (a: number, r: number, z: number, ua: number, ur: number, draw: () => void, roof = false) => {
    const upX = roof ? x(1, 0) : 0, upY = roof ? y(1, 0, 0) - y(0, 0, 0) : -rise;
    c.setTransform(x(ua, ur) * k, (y(ua, ur, 0) - y(0, 0, 0)) * k, upX * k, upY * k, mid + x(a, r) * k, mid + y(a, r, z) * k);
    draw();
  };
  const box = (color: string, left: number, bottom: number, wide: number, tall: number) => { c.fillStyle = color; c.fillRect(left, bottom, wide, tall); };
  const shell = (wide: number, tall: number) => { c.strokeStyle = paint.edge; c.lineWidth = 0.22; c.strokeRect(0, FLOOR, wide, tall - FLOOR); };
  const stripes = (wide: number) => paint.stripes.forEach((color, i) => box(color, 0, 1.15 + i * 0.32, wide, 0.32));

  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, mid * 2, mid * 2);
  // A soft patch on the road, brighter for a live bus so it is found at a glance.
  c.setTransform(k, 0, 0, k * Math.max(flat, 0.35), mid, mid + HEIGHT / 3 * rise * k);
  for (const [size, strength] of [[6.6, 0.16], [5.4, 0.2]] as const) {
    c.fillStyle = quiet ? `rgba(75, 85, 99, ${strength})` : `rgba(255, 176, 46, ${strength * 1.6})`;
    c.beginPath(); c.ellipse(0, 0, size, size, 0, 0, Math.PI * 2); c.fill();
  }

  const side = (doors: boolean) => {
    box(paint.body, 0, FLOOR, LENGTH, HEIGHT - FLOOR);
    stripes(LENGTH);
    box(paint.glass, 0.5, 2.2, LENGTH - 0.5, 1.35);
    for (let post = 2.1; post < LENGTH - 1.6; post += 1.75) box(paint.body, post, 2.2, 0.16, 1.35);
    if (doors) box(paint.glass, LENGTH - 1.9, FLOOR + 0.15, 1.15, 2.2);
    shell(LENGTH, HEIGHT);
    for (const wheel of [2.7, LENGTH - 2.9]) { c.fillStyle = paint.tire; c.beginPath(); c.arc(wheel, FLOOR + 0.25, 0.72, 0, Math.PI * 2); c.fill(); }
  };
  const end = (front: boolean) => {
    box(paint.body, 0, FLOOR, WIDTH, HEIGHT - FLOOR);
    stripes(WIDTH);
    box(paint.glass, 0.25, front ? 1.75 : 2.3, WIDTH - 0.5, front ? 2.2 : 1.3);
    if (front) box(paint.sign, 0.65, 3.3, WIDTH - 1.3, 0.42);
    for (const lamp of [0.3, WIDTH - 0.95]) box(front ? paint.head : paint.tail, lamp, 0.62, 0.65, 0.42);
    shell(WIDTH, HEIGHT);
  };
  const L = LENGTH / 2, W = WIDTH / 2;
  // Only the faces turned to the rider: one side and one end, then the roof over both.
  if (rise > 0.02) {
    if (sin > 0) face(-L, W, 0, 1, 0, () => side(true)); else if (sin < 0) face(-L, -W, 0, 1, 0, () => side(false));
    if (cos < 0) face(L, -W, 0, 0, 1, () => end(true)); else if (cos > 0) face(-L, -W, 0, 0, 1, () => end(false));
  }
  face(-L, -W, HEIGHT, 0, 1, () => {
    box(paint.roof, 0, 0, WIDTH, LENGTH);
    box(paint.unit, 0.9, 1.4, WIDTH - 1.8, 2.6); box(paint.unit, 1.1, LENGTH - 3.6, WIDTH - 2.2, 1.3);
    c.strokeStyle = paint.edge; c.lineWidth = 0.22; c.strokeRect(0, 0, WIDTH, LENGTH);
  }, true);
}
