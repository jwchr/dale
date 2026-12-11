import { useEffect, useState } from 'react';
import type { Strings } from './i18n';

export function GateSource({ t, ageMs = 0, measuredAt }: { t: Strings; ageMs?: number; measuredAt?: number }) {
  const [tickAt, setTickAt] = useState(0);
  const age = ageMs + (measuredAt === undefined ? 0 : Math.max(0, tickAt - measuredAt));
  useEffect(() => {
    if (measuredAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') return;
      const now = performance.now();
      const currentAge = ageMs + Math.max(0, now - measuredAt);
      const step = currentAge < 60_000 ? 1000 : 60_000;
      setTickAt(now);
      timer = setTimeout(schedule, Math.ceil(step - currentAge % step));
    };
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', schedule); };
  }, [ageMs, measuredAt]);
  return <><span className="nowrap">NJ Transit</span> · <span className="nowrap">{t.gateReceiptAge(age)}</span>{age >= 60_000 && <> · {t.gateLatencyNotice}</>}</>;
}
