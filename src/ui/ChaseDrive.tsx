import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { chaseSpeech, type ChaseMargin } from '../domain/chaseSpeech';
import { strings, type Lang } from './i18n';
import { localVoice, primeSpeech, speak, stopSpeech } from './stopAlertOutputs';
import { useScreenWakeLock } from './useScreenWakeLock';
import { versionPill } from './versionPill';

export function ChaseDrive({ lang, now, name, margin, message, busNews, laterStops, bus, busSource, drive, mapDate, phoneSource,
  onDrive, triggerId, fallbackId, onBack, timezone, demo }: {
  lang: Lang; now: number; name: string; margin?: ChaseMargin;
  /** What stands in for the number. It is a state of the bus, why the number is missing, or the drive still being worked out. */
  message: { title: string; detail?: string };
  /** News of the bus that ends the chase for this stop, so it is spoken even when no number was showing. */
  busNews?: string; laterStops: boolean;
  bus?: string; busSource?: string; drive?: string; mapDate?: string; phoneSource?: string;
  onDrive: (close?: () => void) => void; triggerId: string; fallbackId: string;
  onBack: () => void; timezone: string; demo: boolean;
}) {
  const t = strings[lang], s = t.earlierBuses;
  useScreenWakeLock(true);
  const heading = useRef<HTMLHeadingElement>(null), titleId = useId();
  const [spoken, setSpoken] = useState(true);
  const speech = useRef<ReturnType<typeof chaseSpeech>['memory']>(undefined);
  const tracking = !!margin;
  const before = useRef({ tracking, busNews });
  const [status, setStatus] = useState('');
  const unit = margin?.kind === 'late' ? s.lateBy : margin?.kind === 'tight' ? `${s.spare} · ${s.tight}` : s.spare;
  const line = margin ? `${margin.minutes} ${unit}` 
    : message.title === s.cantTell ? message.detail! : [message.title, message.detail].filter(Boolean).join(' ');

  // The direction in brackets gets its own smaller line, so it never leaves half a bracket behind.
  const [, place = name, direction] = /^(.*\S)\s*(\([^()]*\))$/.exec(name) ?? [];

  useLayoutEffect(() => {
    const root = document.getElementById('root');
    const overflow = document.body.style.overflow;
    root?.setAttribute('inert', '');
    document.body.style.overflow = 'hidden';
    onDrive(onBack);
    heading.current?.focus();
    return () => {
      onDrive();
      root?.removeAttribute('inert');
      document.body.style.overflow = overflow;
      (document.getElementById(triggerId) ?? document.getElementById(fallbackId))?.focus({ preventScroll: true });
    };
  }, [onDrive, fallbackId, onBack, triggerId]);

  useEffect(() => {
    const was = before.current;
    if (tracking === was.tracking && busNews === was.busNews) return;
    before.current = { tracking, busNews };
    setStatus(tracking ? s.trackingReturned : [was.tracking && s.trackingLost, busNews].filter(Boolean).join(' '));
  }, [tracking, busNews, s]);
  useEffect(() => {
    if (!spoken) return;
    const silence = () => { if (document.hidden) stopSpeech(); };
    document.addEventListener('visibilitychange', silence);
    return () => { document.removeEventListener('visibilitychange', silence); stopSpeech(); };
  }, [spoken]);
  useEffect(() => {
    if (!spoken || document.hidden) return;
    const { memory, cue } = chaseSpeech(speech.current, margin, performance.now(), busNews);
    const words = cue === 'start' || cue === 'bus' ? `${name}. ${line}` : cue === 'lost' ? `${s.trackingLost} ${line}`
      : cue === 'returned' ? `${s.trackingReturned} ${line}` : line;
    if (!cue || speak(words, lang, true)) speech.current = memory;
  }, [busNews, lang, line, margin, name, now, s, spoken]);

  return createPortal(<section className="ride-full chase-drive" role="dialog" aria-modal="true" aria-labelledby={titleId}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); onBack(); }
      if (event.key !== 'Tab') return;
      const buttons = event.currentTarget.querySelectorAll('button');
      const first = buttons[0], last = buttons[buttons.length - 1];
      if (event.shiftKey ? event.target === first || event.target === heading.current : event.target === last) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }}>
    <div className="chase-drive-content">
      <small className="chase-drive-version" aria-label={`${t.versionLabel} ${versionPill(timezone)}`}>{versionPill(timezone)}</small>
      {demo && <p className="demo-banner">{t.demoBanner}</p>}
      <h1 id={titleId} ref={heading} tabIndex={-1}>{place}{direction && <>{' '}<small>{direction}</small></>}</h1>
      <div className="chase-drive-facts">
        {margin ? <p className="chase-drive-margin" data-kind={margin.kind}>
          <strong className="chase-drive-minutes" style={{ '--digits': Math.max(2, String(margin.minutes).length) } as CSSProperties}>{margin.minutes}</strong>{' '}{unit}
        </p> : <p className={message.title === s.workingDrive ? 'chase-drive-margin' : 'chase-drive-problem'}>
          {message.title}{message.detail && <small>{message.detail}</small>}
        </p>}
        <p className="sr-only" role="status">{status}</p>
        {(bus || busSource) && <p className="chase-drive-bus">{bus}{busSource && <small className="muted">{busSource}</small>}</p>}
        {drive && <p className="chase-drive-time">{drive}{mapDate && <small>{s.trafficOut(mapDate)}</small>}<small className="muted">{phoneSource}</small></p>}
      </div>
    </div>
    <div className="chase-drive-actions">
      {/* Checked on every tick: browsers load their voices late. */}
      {localVoice(lang) && <button type="button" className="chase-drive-spoken" role="switch" aria-checked={spoken} aria-label={s.spokenLabel} onClick={() => {
        if (spoken) stopSpeech(); else primeSpeech();
        setSpoken(!spoken);
      }}>{s.spokenLabel}: {s.spoken(spoken)}</button>}
      <button type="button" className="primary chase-drive-back" onClick={onBack}>{laterStops ? s.laterStops : s.trackingBack}</button>
    </div>
  </section>, document.body);
}
