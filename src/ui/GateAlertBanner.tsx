import { routeLabel } from '../domain/routeDisplay';
import { formatTime12 } from '../domain/time';
import type { GateAnswer } from '../domain/gate';
import type { GateAlert, PostedGate } from '../domain/gateAlert';
import type { Departure } from '../domain/types';
import type { Lang, Strings } from './i18n';

type LiveGate = Extract<GateAnswer, { status: 'posted' }>;

function GateWarning({ t, posted, short }: { t: Strings; posted: LiveGate; short?: boolean }) {
  const { gate, door, printed } = posted;
  return printed && <p className="gate-disagree-card">
    {short ? t.gateDisagreeRow(printed.gate) : t.gateDisagree(t.gatePosted(gate, door), t.gatePosted(printed.gate, printed.door))}
  </p>;
}

export function GateAlertBanner({ alert, dep, posted, dismiss, t, tz, lang }: {
  alert?: GateAlert; dep?: Departure; posted?: LiveGate; dismiss: () => void; t: Strings; tz: string; lang: Lang;
}) {
  if (!dep) return null;
  const words = t.gateWatch;
  const showing = alert && posted;
  const message = showing && (() => {
    // Keep "7:15 a. m." on one line.
    const time = formatTime12(dep.departs, tz, lang).replace(/\s/g, '\u00a0');
    const route = routeLabel(dep.route.shortName, t.gateTurnpikeExpress);
    const gate = t.gatePosted(alert.gate.gate, alert.gate.door);
    return alert.kind === 'changed' && alert.from
      ? words.changed(time, route, gate, t.gatePosted(alert.from.gate, alert.from.door))
      : words.posted(time, route, gate);
  })();
  return <div className={showing ? 'gate-alert-banner' : undefined}>
    <div role="alert">
      {message && <p className="gate-alert-message">{message}</p>}
      {showing && <GateWarning t={t} posted={posted} short />}
    </div>
    {showing && <button type="button" onClick={dismiss}>{words.ok}</button>}
  </div>;
}

export function FollowedGateLine({ t, posted, last, changedFrom, known, slow, fallback }: {
  t: Strings; posted?: LiveGate; last?: PostedGate; changedFrom?: PostedGate; known: boolean; slow: boolean; fallback?: string;
}) {
  const words = t.gateWatch;
  const describe = (gate: PostedGate) => t.gatePosted(gate.gate, gate.door);
  return <div className="followed-gate">
    {posted ? <>
      <p className="gate-big gate-posted">{describe(posted)}</p>
      <GateWarning t={t} posted={posted} />
      {changedFrom && <p className="muted small">{words.changedFrom(describe(changedFrom))}</p>}
    </> : last ? <><p className="gate-last">{words.lastSeen(describe(last))}</p><p>{words.cantConfirm}</p></>
      : known ? <>{fallback && <p>{fallback}</p>}<p>{words.none}</p></>
        : <p>{slow ? words.unavailable : words.checking}</p>}
  </div>;
}
