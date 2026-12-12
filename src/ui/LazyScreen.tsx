import { Component, Suspense, type ReactNode } from 'react';
import type { Strings } from './i18n';

/** A missing optional chunk should leave the current screen and its navigation usable. */
export class LazyScreen extends Component<{ t: Strings; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    const { t, children } = this.props;
    if (this.state.failed) return <p className="warn" role="status">{t.loadingSectionFailed}</p>;
    return <Suspense fallback={<p role="status">{t.loadingSection}</p>}>{children}</Suspense>;
  }
}
