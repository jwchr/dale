import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { parseSplashFlags } from './domain/splash';
import { App } from './ui/App';
import { Splash } from './ui/Splash';
import './ui/styles.css';
import './ui/dashboard.css';
import './ui/skins.css';
import './ui/household.css';
import './ui/themes.css';
import './ui/howSure.css';

const { show } = parseSplashFlags(location.search, navigator.webdriver);
createRoot(document.getElementById('root')!).render(
  <StrictMode><App />{show && <Splash />}</StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => { /* offline cache is optional */ });
}
