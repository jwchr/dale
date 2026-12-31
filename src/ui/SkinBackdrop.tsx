import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useHomePhoto } from './HomePhoto';
// Dale's one background scene (D109 removed the other styles). Owner-authorized photo and original fallback
// artwork only: no official shields, logos or sign designs. Decorative, so hidden from assistive technology.
export type Skin = 'household';
export const DEFAULT_SKIN: Skin = 'household';
/** Street maps follow the page, and the one remaining style is light. */
export function mapIsDark(): boolean { return false; }

/** `later`: the first screen is still on its way, so Dale's own photo waits and leaves it the whole connection. */
export function SkinBackdrop({ skin, later = false }: { skin: Skin; later?: boolean }) {
  const personal = useHomePhoto()?.url;
  // The photo and its crop live in one CSS block (household.css, --household-photo), so swapping the
  // picture changes one file; it is read back here only to wait for it to load.
  const box = useRef<HTMLDivElement>(null);
  const [cssPhoto, setCssPhoto] = useState<string>();
  useLayoutEffect(() => {
    if (!box.current) return;
    const raw = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(getComputedStyle(box.current).getPropertyValue('--household-photo'))?.[1];
    // The built address is relative to the stylesheet in assets/, not to the page (D147: one build, two addresses).
    setCssPhoto(raw && new URL(raw, new URL('assets/', document.baseURI)).href);
  }, []);
  // Only the selected asset is requested; no remote image service or photo rotation.
  const photo = personal ? 'personal' : (cssPhoto?.split('/').pop()?.replace(/\.\w+$/, '') ?? 'household');
  const url = personal ?? cssPhoto;
  const [readyUrl, setReadyUrl] = useState<string>();
  // Readiness belongs to this URL: a late earlier load must never paint the wrong photo.
  // Before the first look at the CSS there is no URL yet: showing the photo then would start its download.
  const ready = !!url && readyUrl === url;
  useEffect(() => {
    if (!url || (later && !personal) || matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)').matches) return;
    let active = true;
    const image = new Image(); image.decoding = 'async'; image.fetchPriority = 'low';
    image.onload = () => { if (active) setReadyUrl(url); };
    image.onerror = () => { if (active) setReadyUrl(undefined); }; image.src = url;
    return () => { active = false; image.onload = null; image.onerror = null; };
  }, [url, later, personal]);
  return (
    <div className="skin-backdrop" aria-hidden="true" data-skin={skin} ref={box}>
      {ready && <div className="photo-backdrop" data-photo={photo} style={personal ? { backgroundImage: `url("${url}")` } : undefined} />}
      {!ready && <svg viewBox="0 0 400 800" preserveAspectRatio="xMidYMax slice" width="100%" height="100%" focusable="false">
        <Daylight />
      </svg>}
    </div>
  );
}

/** Household (#101): a bright day over wooded hills and a river, shown only until the photo loads. */
function Daylight() {
  return <>
    <defs>
      <linearGradient id="hh-sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#8fb8dc" />
        <stop offset="0.5" stopColor="#d7e4ea" />
        <stop offset="0.62" stopColor="#f1e6cc" />
      </linearGradient>
    </defs>
    <rect width="400" height="800" fill="url(#hh-sky)" />
    <path d="M0 470 C70 440 120 455 190 438 C260 420 320 446 400 430 V800 H0Z" fill="#8a9a6a" />
    <path d="M0 520 C80 490 150 512 230 494 C300 478 350 500 400 488 V800 H0Z" fill="#6f8a4c" />
    <path d="M150 800 C180 690 230 620 214 540 L246 540 C262 620 250 700 290 800 Z" fill="#9cbdd3" />
    <path d="M0 600 C90 570 140 600 200 590 C270 578 330 610 400 596 V800 H0Z" fill="#c8923a" opacity="0.55" />
    <path d="M0 680 C100 650 170 690 250 672 C320 656 360 680 400 670 V800 H0Z" fill="#5b7340" />
  </>;
}
