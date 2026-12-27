import './data/addressMove'; // First: what it saves is read as the app starts.
import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { watchForUpdates } from './data/appUpdate';
import { parseSplashFlags } from './domain/splash';
import { App } from './ui/App';
import { strings } from './ui/i18n';
import { Splash } from './ui/Splash';
import './ui/styles.css';
import './ui/dashboard.css';
import './ui/skins.css';
import './ui/household.css';
import './ui/howSure.css';

class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    if (!this.state.failed) return this.props.children;
    const en = strings.en.appRecovery, es = strings.es.appRecovery;
    return <main className="app">
      <div className="warn">
        <p role="alert"><span lang="en">{en.problem}</span><br /><span lang="es">{es.problem}</span></p>
        <button type="button" className="primary" onClick={() => location.reload()}>
          <span lang="en">{en.reload}</span> / <span lang="es">{es.reload}</span>
        </button>
      </div>
    </main>;
  }
}

// Set visibility even when a pinned clock disables the app's clock effect.
const syncVisibility = () => {
  document.documentElement.dataset.pageVisible = String(document.visibilityState !== 'hidden');
};
document.addEventListener('visibilitychange', syncVisibility);
syncVisibility();

const { show } = parseSplashFlags(location.search, navigator.webdriver);
createRoot(document.getElementById('root')!, {
  onCaughtError: () => { /* A raw error or stack can contain rider data. */ },
}).render(
  <StrictMode><AppErrorBoundary><App />{show && <Splash />}</AppErrorBoundary></StrictMode>,
);

if (import.meta.env.PROD) {
  // The offline cache is optional: without it the app still reloads itself when the schedule changes.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).then((reg) => watchForUpdates(reg), () => watchForUpdates());
  } else {
    watchForUpdates();
  }
}
