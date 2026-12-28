import { expect, it } from 'vitest';
import { BUS_PICTURE_PX, drawBusPicture } from '../../src/ui/busPicture';

/** Records the fill colors and every corner of what is drawn, in picture pixels. */
function draw(heading: number, pitch: number, quiet: boolean) {
  const colors = new Set<string>(), corners: [number, number][] = [];
  let t = [1, 0, 0, 1, 0, 0];
  const at = (x: number, y: number) => corners.push([t[0]! * x + t[2]! * y + t[4]!, t[1]! * x + t[3]! * y + t[5]!]);
  const context = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, setTransform: (...next: number[]) => { t = next; }, clearRect: () => {}, beginPath: () => {}, arc: () => {}, ellipse: () => {}, fill: () => {}, strokeRect: () => {},
    fillRect(x: number, y: number, w: number, h: number) { colors.add(this.fillStyle); at(x, y); at(x + w, y); at(x, y + h); at(x + w, y + h); },
  };
  drawBusPicture(context as never, heading, pitch, quiet, 2);
  return { colors, corners };
}

it('wears the NJ Transit stripes live, and none of them once its GPS is quiet', () => {
  const stripes = ['#f47b20', '#b5338a', '#0a3d91'];
  expect([...draw(60, 58, false).colors]).toEqual(expect.arrayContaining(stripes));
  for (const color of stripes) expect(draw(60, 58, true).colors.has(color)).toBe(false);
});

it('fits its picture at every angle the map allows', () => {
  for (let heading = 0; heading < 360; heading += 15) for (const pitch of [0, 30, 58, 72]) {
    for (const [x, y] of draw(heading, pitch, false).corners) {
      expect(Math.min(x, y)).toBeGreaterThanOrEqual(0);
      expect(Math.max(x, y)).toBeLessThanOrEqual(BUS_PICTURE_PX * 2);
    }
  }
});
