import { useEffect, useMemo, useRef, useState } from 'react';
import { chargerQuery, type ChargerAnswer, type ChargerOrder } from '../domain/chargers';
import { distanceM } from '../domain/direction';
import { formatTime12 } from '../domain/time';
import type { Lang } from '../ui/i18n';
import { usePhoneFix } from '../ui/usePhoneFix';
import { askChargers, drivesTo } from './chargeData';
import { easternClock, HACKENSACK, listed, type Listed, type Spot } from './chargeList';
import { chargeStrings as s } from './chargeStrings';
import { PriceForm } from './PriceForm';
import { keepOff, keepYourPrice, placesOff, yourPrices, type Typed, type YourPrice } from './yourPrices';
import './charge.css';

const KEPT = 'dale.charge.v1', LIMITS = [5, 10, 15, 25], PAGE = 20;
const HOUR = 3_600_000, AWAY = 120_000, PATIENCE = 8_000;
/** Moving less than this on the way back to the page changes nothing; a tap on Use my location counts any real move. */
const MOVED_M = 300, TAPPED_M = 30;

interface Settings { miles: number; noNyc: boolean; order: ChargerOrder }
/** The distance, the order and New York City are kept on this phone. The place never is. */
function kept(): Settings {
  let saved: Partial<Settings> = {};
  try { saved = JSON.parse(localStorage.getItem(KEPT) ?? '{}') as Partial<Settings> ?? {}; } catch { /* Private mode, or damaged: the usual settings. */ }
  return { miles: LIMITS.includes(saved.miles!) ? saved.miles! : 10, noNyc: saved.noNyc !== false, order: saved.order === 'nearest' ? 'nearest' : 'cheapest' };
}

/** Only for this one charger, and only behind the sign-in there: nothing in Dale reaches a car. */
const sendLink = (id: string) => `https://drive.jeffchristman.com/my/chargers?id=${encodeURIComponent(id)}`;
const directions = ({ lat, lon }: Spot) => `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${lat},${lon}`;

/** ChargePoint's own map, close in on this place: one more tap there shows the price and every fee. */
// The company's own map, close in on this place: one more tap there shows the price now and every fee.
// Tesla's shows prices that change with how full the place is, which the list misses.
const pricePage = ({ company, lat, lon }: Spot & { company: string }) =>
  company === 'ChargePoint' ? `https://driver.chargepoint.com/mapCenter/${lat}/${lon}/18`
    : company === 'Tesla' ? `https://www.tesla.com/findus?bounds=${[lat + 0.003, lon + 0.004, lat - 0.003, lon - 0.004].map((n) => n.toFixed(4))}` // north, east, south, west
      : '';

/** The phone's place once it says, and Hackensack when it won't or hasn't yet. */
function useStart(now: number) {
  const [here, setHere] = useState<Spot>(), [looking, setLooking] = useState(true), [attempt, setAttempt] = useState(0), [waited, setWaited] = useState(false);
  const { phone, gps } = usePhoneFix(looking, now, attempt), tapped = useRef(false), found = useRef(0);
  useEffect(() => {
    if (!phone || !looking) return;
    const spot = { lat: phone.lat, lon: phone.lon }, least = tapped.current ? TAPPED_M : MOVED_M;
    setHere(last => last && distanceM(last, spot) < least ? last : spot);
    tapped.current = false;
    found.current = performance.now();
    setLooking(false); // one look is enough, and spares the battery
  }, [phone, looking]);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), PATIENCE);
    const back = () => { if (document.visibilityState === 'visible' && performance.now() - found.current > AWAY) setLooking(true); };
    document.addEventListener('visibilitychange', back);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', back); };
  }, []);
  const why = gps === 'denied' ? s.off : gps === 'failed' || gps === 'unsupported' ? s.missed : undefined;
  const inside = here && chargerQuery({ ...here, miles: 10, leaveOutNyc: true, order: 'nearest' });
  const start = here ? inside ? here : HACKENSACK : why || waited ? HACKENSACK : undefined;
  return {
    start,
    said: here ? !inside ? `${s.outside} ${s.from}` : looking && why ? `${why} ${s.last}` : undefined : start && `${why ?? s.stillHere} ${s.from}`,
    look: () => { tapped.current = true; setLooking(true); setAttempt(n => n + 1); },
  };
}

type Memory = { from: string; drives: Map<string, number>; answers: Map<string, ChargerAnswer> };
type Found = { key: string; answer: ChargerAnswer; drives: ReadonlyMap<string, number> };

/** The stations for one question, with the drives. The last list stays, out of reach, until the next one is whole. */
function useChargers(api: string, start: Spot | undefined, { miles, noNyc, order }: Settings, now: number) {
  const [found, setFound] = useState<Found>(), [trouble, setTrouble] = useState<'failed' | 'busy'>(), [ready, setReady] = useState(''), [again, setAgain] = useState(0);
  const query = start && chargerQuery({ ...start, miles, leaveOutNyc: noNyc, order }), hour = Math.floor(now / HOUR);
  const key = query ? JSON.stringify([query, hour]) : '', latest = useRef({ query, now });
  latest.current = { query, now };
  const saved = useRef<Memory>(undefined);
  useEffect(() => {
    const { query, now } = latest.current;
    if (!query) return;
    const { lat, lon } = query, at = `${lat},${lon}`, stop = new AbortController();
    // Going back and forth between Cheapest and Nearest asks for nothing twice from the same place.
    const memory: Memory = saved.current?.from === at ? saved.current : { from: at, drives: new Map(), answers: new Map() };
    saved.current = memory;
    void (async () => {
      const answer = memory.answers.get(key) ?? await askChargers(api, query, stop.signal);
      if (stop.signal.aborted) return;
      if (!answer || answer === 'busy') { setTrouble(answer ?? 'failed'); setReady(key); return; }
      memory.answers.set(key, answer);
      const missing = answer.rows.filter(row => !memory.drives.has(row.id));
      if (missing.length) for (const [id, drive] of await drivesTo(api, { lat, lon }, missing, stop.signal, now)) memory.drives.set(id, drive);
      if (stop.signal.aborted) return;
      setFound({ key, answer, drives: new Map(memory.drives) });
      setTrouble(undefined);
      setReady(key);
    })();
    return () => stop.abort();
  }, [api, key, again]);
  return { found, trouble: ready === key ? trouble : undefined, waiting: ready !== key, retry: () => { setReady(''); setAgain(n => n + 1); } };
}

/** What to call a place where only its name shows. */
const nameOf = ({ company, street, city }: Listed['row']) => [company, street, city].filter(Boolean).join(', ');

/** Stands where a card was just taken off, so a slip of the thumb is one tap to undo. It goes with the next list. */
function TakenOff({ place, kept, back }: { place: string; kept: boolean; back: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  return <li className="charge-gone"><p>{s.isOff(place)}{!kept && ` ${s.notKept}`}</p><button type="button" ref={button} aria-label={`${s.putBack}: ${place}`} onClick={back}>{s.putBack}</button></li>;
}

function Station({ item: { row, cost, miles }, logo, yours, save, takeOff }: { item: Listed; logo?: string; yours?: YourPrice; save: (price: Typed | undefined) => boolean; takeOff: () => void }) {
  const address = [row.street, row.city].filter(Boolean).join(', ');
  return <li>
    <div className="charge-top">
      {logo ? <img className="charge-logo" src={`data:image/webp;base64,${logo}`} alt="" /> : <span className="charge-logo charge-letter" aria-hidden="true">{row.company[0]}</span>}
      <div><h2>{row.company}</h2><a className="charge-address" href={directions(row)} target="_blank" rel="noreferrer" aria-label={s.maps(address)}>{address}</a></div>
      {!row.nacs && <span className="charge-ccs">CCS</span>}
    </div>
    {row.closed && <p className="charge-closed">{s.closed}</p>}
    <details>
      <summary>
        <span className="charge-cost"><strong data-none={cost.rank === Infinity && !cost.unit} data-old={!!cost.old}>{cost.big}</strong>{cost.unit}</span>{' '}
        {miles === undefined ? <span>{s.noMiles}</span> : <b>{miles.toFixed(1)} {s.roadMiles}</b>}{' '}
        <span className="charge-open">{s.details}</span>{' '}
        {cost.old && <><span className="charge-old">{cost.old}</span>{' '}</>}
        {cost.note && <span className="charge-note">{cost.note}</span>}
      </summary>
      <p>{[s.chargers(row.stalls), row.kw && s.power(row.kw), row.nacs ? s.nacs : s.ccs].filter(Boolean).join(', ')}</p>
      {cost.more && <p>{cost.more}</p>}
      {pricePage(row) && <a className="charge-live" href={pricePage(row)} target="_blank" rel="noreferrer">{s.live(row.company)}</a>}
      <PriceForm row={row} yours={yours} save={save} />
      <button type="button" className="charge-enter" aria-label={`${s.markOff}: ${nameOf(row)}`} onClick={takeOff}>{s.markOff}</button>
    </details>
    <a className="charge-send" href={sendLink(row.id)} target="_blank" rel="noreferrer" aria-label={s.sendTo(`${row.company}, ${row.street}`)}>{s.send}</a>
  </li>;
}

/** Fast chargers of every company near the phone, with what each costs right now (D132). */
export function ChargeTab({ api, now }: { api: string; lang: Lang; now: number }) {
  const [settings, setSettings] = useState(kept), [open, setOpen] = useState(false), [shown, setShown] = useState(PAGE), [logos, setLogos] = useState<ReadonlyMap<string, string>>(new Map());
  const { start, said, look } = useStart(now), { found, trouble, waiting, retry } = useChargers(api, start, settings, now);
  useEffect(() => { let on = true; import('./logos.json').then(({ default: all }) => { if (on) setLogos(new Map(Object.entries(all))); }, () => undefined); return () => { on = false; }; }, []);
  const change = (next: Partial<Settings>) => {
    const all = { ...settings, ...next };
    setSettings(all);
    setShown(PAGE);
    try { localStorage.setItem(KEPT, JSON.stringify(all)); } catch { /* Not kept: the choice still holds until Dale closes. */ }
  };
  const [yours, setYours] = useState(yourPrices);
  const save = (id: string, price: Typed | undefined) => { const { all, kept } = keepYourPrice(id, price && { ...price, at: now }); setYours(all); return kept; };
  const [off, setOff] = useState(placesOff), [offKept, setOffKept] = useState(true), gear = useRef<HTMLButtonElement>(null);
  const mark = (id: string, name: string | undefined) => { const { all, kept } = keepOff(id, name); setOff(all); setOffKept(kept); };
  const clock = easternClock(now), { miles, order, noNyc } = settings;
  // Prices change on the minute, so the list is worked out again then and not on every tick.
  // A price just saved changes its card and not the order, which follows with the next list.
  const placed = useMemo(() => ({ yours, off }), [found, miles, order]);
  // One just marked as not available leaves a line with Put back in its place until then.
  const list = useMemo(() => found && listed(found.answer.rows.filter(({ id }) => !(off[id] && placed.off[id])), found.drives, { miles, order }, now, yours, placed.yours), [found, miles, order, clock, yours, off, placed]);
  const left = list?.filter(({ row }) => !off[row.id]).length ?? 0;
  const status = !start ? s.finding : waiting ? s.measuring : trouble ? undefined : list && (left ? s.found(left) : s.none(miles, miles === LIMITS.at(-1), noNyc));
  return <div className="charge-tab" lang="en">
    <h1 className="sr-only">{s.title}</h1>
    <div className="dash-panel charge-bar">
      <div className="charge-head">
        <div className="charge-sort" role="group" aria-label={s.order}>
          {(['cheapest', 'nearest'] as const).map(way => <button type="button" key={way} aria-pressed={order === way} onClick={() => change({ order: way })}>{s[way]}</button>)}
        </div>
        <button type="button" ref={gear} className="charge-gear" aria-label={s.settings} aria-expanded={open} aria-controls="charge-settings" onClick={() => setOpen(!open)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="12" cy="12" r="6.5" /><circle cx="12" cy="12" r="2.25" /><path strokeWidth="3.5" d="M12 2v3M12 19v3M2 12h3M19 12h3M4.93 4.93l2.12 2.12M16.95 16.95l2.12 2.12M4.93 19.07l2.12-2.12M16.95 7.05l2.12-2.12" /></svg></button>
      </div>
      <div id="charge-settings" className="charge-settings" hidden={!open}>
        <label><input type="checkbox" checked={noNyc} onChange={e => change({ noNyc: e.target.checked })} />{s.noNycLong}</label>
        <label>{s.within}<select value={miles} onChange={e => change({ miles: Number(e.target.value) })}>{LIMITS.map(n => <option key={n} value={n}>{s.limit(n)}</option>)}</select></label>
        <button type="button" onClick={look}>{s.here}</button>
        {Object.keys(off).length > 0 && <section className="charge-offs" aria-label={s.offTitle}><h2>{s.offTitle}</h2><ul role="list">
          {Object.entries(off).map(([id, name]) => <li key={id}>{name}<button type="button" aria-label={`${s.putBack}: ${name}`} onClick={() => { mark(id, undefined); gear.current?.focus(); }}>{s.putBack}</button></li>)}
        </ul></section>}
      </div>
    </div>
    {said && <div className="dash-panel charge-said"><p role="status">{said}</p>{!open && <button type="button" onClick={look}>{s.here}</button>}</div>}
    {/* The count is for screen readers; the cards say it to everyone else. */}
    <p className={!status || (start && !waiting && list?.length) ? 'sr-only' : 'dash-panel charge-said'} role="status">{status}</p>
    {trouble && <div className="dash-panel charge-trouble" role="status"><p>{trouble === 'busy' ? s.busy : s.failed}</p><button type="button" onClick={retry}>{s.retry}</button></div>}
    {list && !trouble && <>
      {!waiting && list.some(item => item.miles === undefined) && <div className="dash-panel charge-trouble" role="status"><p>{s.someMissing}</p><button type="button" onClick={retry}>{s.retry}</button></div>}
      <ul className="charge-list" role="list" inert={waiting}>{list.slice(0, shown).map(item => off[item.row.id]
        ? <TakenOff key={item.row.id} place={off[item.row.id]!} kept={offKept} back={() => mark(item.row.id, undefined)} />
        : <Station key={item.row.id} item={item} logo={logos.get(item.row.company)} yours={yours[item.row.id]} save={price => save(item.row.id, price)} takeOff={() => mark(item.row.id, nameOf(item.row))} />)}</ul>
      {list.length > shown && !waiting && <button type="button" className="charge-more" onClick={() => setShown(shown + PAGE)}>{s.more}</button>}
      <p className="dash-panel charge-credits">{s.read(formatTime12(found!.answer.at, 'America/New_York'))}<a href="https://dcfctracker.com" target="_blank" rel="noreferrer">DCFC Tracker</a>. {s.drives}<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">{s.osm}</a>{s.by}<a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noreferrer">FOSSGIS</a>. <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">{s.fix}</a>. {s.logos}</p>
    </>}
  </div>;
}
