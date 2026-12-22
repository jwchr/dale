import { useEffect, useRef } from 'react';

/**
 * Three slow premiere searchlights over the Hackensack Hills picture (941 x 1672, signed art by the owner's Codex chat).
 * The picture never moves; only these cones do. The canvas ignores touches. Reduced motion, and Dale's own "live motion"
 * switch being off, draw one still frame. Beam origins are fractions of the picture, so they follow the cover crop.
 */
const ART_W = 941, ART_H = 1672;
const LIGHTS = [
  { x: .15, y: .475, center: .15, swing: .29, periods: 10.9, phase: .3, width: .070, brightness: .72 },
  { x: .52, y: .454, center: -.045, swing: .245, periods: 14.3, phase: 2.28, width: .049, brightness: .52 },
  { x: .86, y: .452, center: -.12, swing: .32, periods: 12.7, phase: 4.45, width: .065, brightness: .78 },
];

export function Searchlights() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current, ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let width = 0, height = 0, artW = 0, artH = 0, artX = 0, artY = 0, frame = 0;
    const still = () => reduced.matches || navigator.webdriver || document.documentElement.dataset.liveMotion === 'off';
    function beam(light: typeof LIGHTS[number], seconds: number) {
      const x = artX + light.x * artW, y = artY + light.y * artH;
      const angle = light.center + Math.sin(seconds * 2 * Math.PI / light.periods + light.phase) * light.swing;
      const length = height * 1.18, endX = x + Math.sin(angle) * length, endY = y - Math.cos(angle) * length;
      const nx = Math.cos(angle), ny = Math.sin(angle), base = height * .0015, spread = length * light.width;
      // Two gradients per beam (the first five slices are a little fainter), shared by all 13 slices.
      const makeGrad = (a: number) => {
        const grad = ctx!.createLinearGradient(x, y, endX, endY);
        grad.addColorStop(0, `rgba(229,235,255,${a * .85})`); grad.addColorStop(.16, `rgba(213,226,255,${a})`);
        grad.addColorStop(.48, `rgba(198,219,255,${a * .71})`); grad.addColorStop(.82, `rgba(193,212,255,${a * .18})`);
        grad.addColorStop(1, 'rgba(185,209,255,0)');
        return grad;
      };
      const faint = makeGrad(light.brightness * .045), strong = makeGrad(light.brightness * .056);
      for (let i = 0; i < 13; i++) {
        const factor = 1 - i * .053;
        ctx!.beginPath();
        ctx!.moveTo(x - nx * base, y - ny * base); ctx!.lineTo(endX - nx * spread * factor, endY - ny * spread * factor);
        ctx!.lineTo(endX + nx * spread * factor, endY + ny * spread * factor); ctx!.lineTo(x + nx * base, y + ny * base);
        ctx!.closePath(); ctx!.fillStyle = i < 5 ? faint : strong; ctx!.fill();
      }
    }
    function draw(seconds: number) {
      ctx!.clearRect(0, 0, width, height); ctx!.globalCompositeOperation = 'lighter';
      for (const light of LIGHTS) beam(light, seconds);
      ctx!.globalCompositeOperation = 'source-over';
    }
    function resize() {
      const box = canvas!.getBoundingClientRect(), scale = Math.min(window.devicePixelRatio || 1, 1.75);
      width = box.width; height = box.height;
      const cover = Math.max(width / ART_W, height / ART_H);
      artW = ART_W * cover; artH = ART_H * cover; artX = (width - artW) / 2; artY = (height - artH) / 2;
      canvas!.width = Math.round(width * scale); canvas!.height = Math.round(height * scale);
      ctx!.setTransform(scale, 0, 0, scale, 0, 0);
      if (still()) draw(0);
    }
    const loop = (ms: number) => { draw(ms / 1000); frame = requestAnimationFrame(loop); };
    const start = () => { cancelAnimationFrame(frame); if (still()) draw(0); else frame = requestAnimationFrame(loop); };
    const observer = new ResizeObserver(resize), motion = new MutationObserver(start);
    observer.observe(canvas); reduced.addEventListener('change', start);
    motion.observe(document.documentElement, { attributes: true, attributeFilter: ['data-live-motion'] });
    resize(); start();
    return () => { cancelAnimationFrame(frame); observer.disconnect(); motion.disconnect(); reduced.removeEventListener('change', start); };
  }, []);
  return <canvas ref={ref} className="searchlights" aria-hidden="true" />;
}
