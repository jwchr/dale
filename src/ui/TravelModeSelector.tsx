import { ButtonLabel } from './BilingualButtons';
import type { Ref } from 'react';
import type { Strings } from './i18n';

export type TravelMode = 'bus' | 'train' | 'car' | 'charge' | 'map';

/** Original vehicle silhouettes, not agency logos. Native buttons retain Enter/Space support. */
export function TravelModeSelector({ mode, onChange, t, trainRef, live = false }: {
  mode: TravelMode; onChange: (mode: TravelMode) => void; t: Strings; trainRef?: Ref<HTMLButtonElement>;
  /** Car, Charge and Map are all live readings, so they are offered only where Dale's server can be asked. */
  live?: boolean;
}) {
  return <nav className="travel-mode" aria-label={t.journey.compare}>
    <button type="button" aria-pressed={mode === 'bus'} onClick={() => onChange('bus')}>
      <svg viewBox="0 0 48 30" aria-hidden="true" focusable="false"><path d="M4 5h32q6 0 7 7l1 10H3V8q0-3 1-3Z" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M7 8h27v8H7Zm30 1 3 1 1 6h-4Z" fill="currentColor" /><path d="M5 19h36" stroke="currentColor" strokeWidth="2" />
        <circle cx="12" cy="23" r="4" fill="currentColor" /><circle cx="36" cy="23" r="4" fill="currentColor" /></svg>
      <span><ButtonLabel translate={other => other.journey.busMode}>{t.journey.busMode}</ButtonLabel></span>
    </button>
    <button type="button" ref={trainRef} aria-pressed={mode === 'train'} onClick={() => onChange('train')}>
      <svg viewBox="0 0 48 30" aria-hidden="true" focusable="false"><path d="M12 4q12-5 24 0l2 18H10Z" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M15 6h8v8h-8Zm10 0h8v8h-8Z" fill="currentColor" /><circle cx="16" cy="18" r="2" fill="currentColor" /><circle cx="32" cy="18" r="2" fill="currentColor" />
        <path d="m16 23-4 5m20-5 4 5M14 26h20" stroke="currentColor" strokeWidth="2" /></svg>
      <span><ButtonLabel translate={other => other.journey.trainMode}>{t.journey.trainMode}</ButtonLabel></span>
    </button>
    {live && <button type="button" aria-pressed={mode === 'car'} onClick={() => onChange('car')}>
      <svg viewBox="0 0 48 30" aria-hidden="true" focusable="false"><path d="M6 20v-5l4-7h24l5 7h3v5Z" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M12 10h9v5h-12Zm12 0h9l3 5H24Z" fill="currentColor" /><circle cx="14" cy="22" r="4" fill="currentColor" /><circle cx="35" cy="22" r="4" fill="currentColor" /></svg>
      <span><ButtonLabel translate={other => other.journey.carMode}>{t.journey.carMode}</ButtonLabel></span>
    </button>}
    {live && <button type="button" aria-pressed={mode === 'charge'} onClick={() => onChange('charge')}>
      <svg className="bolt" viewBox="12 0 24 30" aria-hidden="true" focusable="false"><path d="M27 1 13 17h9l-2 12 15-17h-9Z" fill="currentColor" /></svg>
      <span><ButtonLabel translate={other => other.journey.chargeMode}>{t.journey.chargeMode}</ButtonLabel></span>
    </button>}
    {live && <button type="button" aria-pressed={mode === 'map'} onClick={() => onChange('map')}>
      <svg viewBox="4 0 40 30" aria-hidden="true" focusable="false"><path d="M7 7 18 3l12 4 11-4v20l-11 4-12-4-11 4ZM18 3v20M30 7v20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" /></svg>
      <span><ButtonLabel translate={other => other.journey.mapMode}>{t.journey.mapMode}</ButtonLabel></span>
    </button>}
  </nav>;
}
