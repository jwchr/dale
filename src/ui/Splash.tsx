import { useLayoutEffect, useRef, useState } from 'react';
import type { Mascot } from '../domain/splash';
import './Splash.css';
// Imported so Vite gives each picture a content-hashed name: new art gets a new name, never a stale saved copy (Neon Dec05 k).
import busUrl from '../assets/splash/mascot-1.webp';
import signUrl from '../assets/splash/mascot-2.webp';

const IMAGE_DEADLINE_MS = 350;
const MAX_SPLASH_MS = 1300;

export function Splash({ mascot }: { mascot: Mascot }) {
  const [show, setShow] = useState(true);
  const [ready, setReady] = useState(false);
  const imageDeadline = useRef(0);
  const dismiss = () => setShow(false);

  useLayoutEffect(() => {
    if (!show) return;
    const skip = () => setShow(false);
    imageDeadline.current = performance.now() + IMAGE_DEADLINE_MS;
    const timer = window.setTimeout(skip, MAX_SPLASH_MS);
    window.addEventListener('keydown', skip, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', skip, true);
    };
  }, [show]);

  if (!show) return null;
  return (
    <div
      className="dale-splash"
      aria-hidden="true"
      onClick={dismiss}
      onAnimationEnd={(event) => { if (event.target === event.currentTarget) dismiss(); }}
    >
      <div className="dale-splash-sun" />
      <svg className="dale-splash-city" viewBox="0 0 1240 410" preserveAspectRatio="xMidYMax slice" focusable="false">
        <defs>
          <linearGradient id="dale-splash-street" x2="0" y2="1">
            <stop stopColor="#83918a"/>
            <stop offset="1" stopColor="#647772"/>
          </linearGradient>
        </defs>
        <g fill="#fdf0d9" opacity=".56">
          <path d="M113 113q48-16 89-8 53-15 122 0l-38 5zM856 75q63-13 121-1 53-10 110 6l-43 4z"/>
          <path d="M388 84q33-12 72-7 36-8 77 0l-27 6zM699 161q36-11 92-4 32-6 69 0l-22 5z"/>
        </g>
        <path fill="#acaaa3" d="M0 264v-63h26v-31h13v-12h24v12h12v38h37v-71h34v-12h14v12h21v87h32v-55h28v-21h16v21h18v-37h43v46h28v-19h28v48h24v-57h14v-20h40v67h54v-20h35v-35h43v-10h15v10h19v42h33v-47h37v49h41v-33h47v-18h36v57h24v-35h44v58h42v-87h23v-11h13v11h12v34h31v-43h49v64h26v-32h38v-15h25v-10h35v10h32v91z"/>
        <path fill="#7c8b87" d="M0 271v-37h47v-34h13v-14h24v14h18v33h33v-67h41v13h18v48h25v-50h14v-19h38v19h16v65h38v-41h42v21h29v-63h52v51h25v-47h55v60h40v-58h48v12h14v54h23v-33h45v34h17v-47h31v-24h50v78h33v-57h42v-15h31v86h29v-56h50v-19h18v19h14v48h23v-72h64v55h42v-61h28v12h24v50h57v-30h28v81z"/>
        <path fill="none" stroke="#f7efd9" strokeWidth="3" opacity=".4" d="M151 186h14m-14 11h14m-14 11h14m79-19h16m-16 11h16m315-23h18m-18 11h18m153-10h15m-15 11h15m62-15h20m-20 11h20m182-16h16m-16 11h16"/>
        <path fill="#9eaaa0" d="M0 253q274-9 549 4t691-8v32H0z"/>
        <path fill="url(#dale-splash-street)" d="M0 278q521-34 1240 0v132H0z"/>
        <path fill="none" stroke="#c0c7b3" strokeWidth="2" opacity=".44" d="M0 288q589-35 1240 0M0 342q572-45 1240-10"/>
        <path fill="none" stroke="#e1d8b6" strokeWidth="3" opacity=".48" d="M55 355l112-4m76-2 112-3m72-2 112-2m78-1h112m78 0 112 2m78 2 112 3"/>
      </svg>

      <svg className="dale-splash-landmark dale-splash-empire" viewBox="0 0 64 168" focusable="false">
        <path d="M0 168v-45h6V80h11V57h8V46h4V13h2V0h2v13h2v33h4v11h8v23h11v43h6v45z"/>
        <path d="M24 90v32m8-52v61m8-41v32" fill="none" stroke="#f7efd9" strokeWidth="2" opacity=".35"/>
      </svg>
      <svg className="dale-splash-landmark dale-splash-chrysler" viewBox="0 0 53 145" focusable="false">
        <path d="M0 145V83h7V66a9 9 0 0 1 7-9q0-8 6-11 0-6 5-10V0h2v36q5 4 5 10 6 3 6 11a9 9 0 0 1 7 9v17h8v62z"/>
        <path d="M24 53l2-3 2 3m-9 12 3-4 3 4m3 0 3-4 3 4m-20 9 4-4 4 4m8 0 4-4 4 4" fill="none" stroke="#f7efd9" strokeWidth="1.5" opacity=".65"/>
      </svg>
      <div className="dale-splash-stage">
        <svg className="dale-splash-wordmark" role="img" aria-label="Dale!" viewBox="0 0 320 125" focusable="false">
          <defs>
            <path id="dale-splash-letter-d" fillRule="evenodd" d="M23 16h27c29 0 44 15 44 39 0 30-21 51-53 51H9zm19 19-8 52h8c18 0 30-12 30-31 0-14-7-21-22-21z"/>
            <path id="dale-splash-letter-a" fillRule="evenodd" d="M143 47l2-7h20l-10 52q-1 4 3 4l4-1-2 9q-5 4-13 4-10 0-13-8-9 8-21 8-23 0-23-24 0-18 11-32 10-13 26-13 10 0 16 8zm-6 14q-3-6-10-6-8 0-13 9-5 8-5 17 0 10 9 10 11 0 15-15z"/>
            <path id="dale-splash-letter-l" d="M180 16h22l-13 70q-2 8 4 8l6-1-2 11q-7 4-16 4-17 0-14-18z"/>
            <path id="dale-splash-letter-e" fillRule="evenodd" d="M222 81q1 12 16 12 10 0 20-6l-3 16q-10 5-24 5-29 0-29-26 0-18 12-31 11-12 29-12 23 0 23 18 0 24-44 24zm2-12q23-1 23-10 0-6-6-6-10 0-17 16z"/>
            <path id="dale-splash-letter-bang" d="M284 16h24l-17 63h-17zm-7 70q11 0 11 10 0 12-13 12-11 0-11-10 0-12 13-12z"/>
          </defs>
          <g strokeLinejoin="round">
            <g className="dale-splash-letter">
              <use href="#dale-splash-letter-d" y="5" fill="#557760" stroke="#557760" strokeWidth="11"/>
              <use href="#dale-splash-letter-d" fill="var(--dale-splash-green)" stroke="var(--dale-splash-cream)" strokeWidth="9" paintOrder="stroke"/>
            </g>
            <g className="dale-splash-letter">
              <use href="#dale-splash-letter-a" y="5" fill="#557760" stroke="#557760" strokeWidth="11"/>
              <use href="#dale-splash-letter-a" fill="var(--dale-splash-green)" stroke="var(--dale-splash-cream)" strokeWidth="9" paintOrder="stroke"/>
            </g>
            <g className="dale-splash-letter">
              <use href="#dale-splash-letter-l" y="5" fill="#557760" stroke="#557760" strokeWidth="11"/>
              <use href="#dale-splash-letter-l" fill="var(--dale-splash-green)" stroke="var(--dale-splash-cream)" strokeWidth="9" paintOrder="stroke"/>
            </g>
            <g className="dale-splash-letter">
              <use href="#dale-splash-letter-e" y="5" fill="#557760" stroke="#557760" strokeWidth="11"/>
              <use href="#dale-splash-letter-e" fill="var(--dale-splash-green)" stroke="var(--dale-splash-cream)" strokeWidth="9" paintOrder="stroke"/>
            </g>
            <g className="dale-splash-letter">
              <use href="#dale-splash-letter-bang" y="5" fill="#557760" stroke="#557760" strokeWidth="11"/>
              <use href="#dale-splash-letter-bang" fill="var(--dale-splash-yellow)" stroke="var(--dale-splash-cream)" strokeWidth="9" paintOrder="stroke"/>
              <use href="#dale-splash-letter-bang" fill="var(--dale-splash-yellow)" stroke="var(--dale-splash-green)" strokeWidth="2.5" paintOrder="stroke"/>
            </g>
          </g>
        </svg>
        <img
          className="dale-splash-mascot"
          data-mascot={mascot}
          data-ready={ready}
          src={mascot === 1 ? busUrl : signUrl}
          width={mascot === 1 ? 579 : 410}
          height={560}
          alt=""
          onLoad={() => { if (performance.now() <= imageDeadline.current) setReady(true); }}
        />
      </div>
    </div>
  );
}
