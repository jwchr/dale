import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseSplashFlags, pickMascot, SPLASH_LAST_KEY, type Mascot } from './domain/splash';
import { App } from './ui/App';
import { Splash } from './ui/Splash';
import './ui/styles.css';
import './ui/dashboard.css';
import './ui/skins.css';
import './ui/household.css';
import './ui/themes.css';
import './ui/howSure.css';

function startupMascot(): Mascot | undefined {
  const { show, mascot } = parseSplashFlags(location.search, navigator.webdriver);
  if (!show) return;
  const random = Math.random();
  try {
    const chosen = mascot ?? pickMascot(localStorage.getItem(SPLASH_LAST_KEY), random);
    localStorage.setItem(SPLASH_LAST_KEY, String(chosen));
    return chosen;
  } catch {
    return mascot ?? pickMascot(null, random);
  }
}

const mascot = startupMascot();
createRoot(document.getElementById('root')!).render(
  <StrictMode><App />{mascot && <Splash mascot={mascot} />}</StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => { /* offline cache is optional */ });
}
