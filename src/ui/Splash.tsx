import { useLayoutEffect, useRef, useState } from 'react';
import './Splash.css';
// Vite hashes both assets so a saved copy cannot keep showing older art.
import videoUrl from '../assets/splash/opening-9x16.mp4';
import posterUrl from '../assets/splash/opening-last.webp';

const FADE_MS = 300;
const MAX_SPLASH_MS = 3200;
const STILL_MS = 1000;

export function Splash() {
  const [show, setShow] = useState(true);
  const [fading, setFading] = useState(false);
  const [still, setStill] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const videoRef = useRef<HTMLVideoElement>(null);
  const dismiss = () => setShow(false);

  useLayoutEffect(() => {
    if (!show) return;
    const skip = () => setShow(false);
    // The key that skips the opening must not also press the app control under it.
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      skip();
    };
    // Start fading early enough to finish within the mount deadline, even if play() never settles.
    const fade = window.setTimeout(() => setFading(true), MAX_SPLASH_MS - FADE_MS);
    const cap = window.setTimeout(skip, MAX_SPLASH_MS);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(cap);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [show]);

  useLayoutEffect(() => {
    if (!show || !fading) return;
    // Removal does not depend on transitionend (background tabs can suppress it).
    const timer = window.setTimeout(() => setShow(false), FADE_MS);
    return () => window.clearTimeout(timer);
  }, [show, fading]);

  useLayoutEffect(() => {
    if (!show) return;
    if (still) {
      const timer = window.setTimeout(() => setFading(true), STILL_MS - FADE_MS);
      return () => window.clearTimeout(timer);
    }
    const video = videoRef.current;
    if (!video) return;
    let active = true;
    video.muted = true;
    void video.play().catch(() => { if (active) setStill(true); });
    return () => {
      active = false;
      video.pause();
    };
  }, [show, still]);

  if (!show) return null;
  return (
    <div
      className="dale-splash"
      data-fading={fading}
      aria-hidden="true"
      onClick={dismiss}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === 'opacity') dismiss();
      }}
    >
      {still ? <img className="dale-splash-media" src={posterUrl} width={720} height={1280} alt="" /> : (
        <video
          ref={videoRef}
          className="dale-splash-media"
          src={videoUrl}
          width={720}
          height={1280}
          muted
          playsInline
          autoPlay
          preload="auto"
          onEnded={() => setFading(true)}
          onError={() => setStill(true)}
        />
      )}
    </div>
  );
}
