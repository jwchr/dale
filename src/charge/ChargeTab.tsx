import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { chargerQuery, type ChargerAnswer, type ChargerOrder, type SeenPrice, type Typed } from '../domain/chargers';
import { formatTime12 } from '../domain/time';
import type { Lang } from '../ui/i18n';
import { usePhoneFix } from '../ui/usePhoneFix';
import { hasCode, takeCode } from './backFromSignIn';
import { askChargers, drivesTo, openRoads, type Roads } from './chargeData';
import { afterFix, easternClock, HACKENSACK, listed, SURE_M, type Listed, type Placed, type Spot } from './chargeList';
import { chargeStrings as s } from './chargeStrings';
import { PriceForm } from './PriceForm';
import { beGuest, dropLeftover, finishSignIn, forgetKey, leftovers, sendChange, signInPage, signOut, who, type Change, type Changed } from './yourPrices';
import './charge.css';

const KEPT = 'dale.charge.v1', LIMITS = [5, 10, 15, 25], PAGE = 20;
const HOUR = 3_600_000, AWAY = 120_000, PATIENCE = 8_000;
/** The list waits this long for its miles, so that it needn't move once shown; after that it shows, and they fill in. */
const SOON = 700;
/** The phone's first fix is often a rough one. It is used at once, and the phone is watched this long for one it is sure of (SURE_M). */
const SETTLE = 20_000;
/** While the tab shows, the phone is asked again this often, so the miles follow a car on its way. A phone that hasn't moved changes nothing. */
const AGAIN = 60_000;

interface Settings { miles: number; noNyc: boolean; order: ChargerOrder; /** A ChargePoint account, which halves its fee. */ account: boolean }
/** The distance, the order, New York City and the account are kept on this phone. The place never is. */
function kept(): Settings {
  let saved: Partial<Settings> = {};
  try { saved = JSON.parse(localStorage.getItem(KEPT) ?? '{}') as Partial<Settings> ?? {}; } catch { /* Private mode, or damaged: the usual settings. */ }
  return { miles: LIMITS.includes(saved.miles!) ? saved.miles! : 10, noNyc: saved.noNyc !== false, account: saved.account === true, order: saved.order === 'nearest' ? 'nearest' : 'cheapest' };
}

/** Only for this one charger, and only behind the sign-in there: nothing in Dale reaches a car. */
const sendLink = (id: string) => `https://drive.jeffchristman.com/my/chargers?id=${encodeURIComponent(id)}`;
const directions = ({ lat, lon }: Spot) => `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${lat},${lon}`;

// The company's own map, close in on this place: one more tap there shows the price now and every fee.
// Tesla's shows prices that change with how full the place is, which the list misses.
const pricePage = ({ company, lat, lon }: Spot & { company: string }) =>
  company === 'ChargePoint' ? `https://driver.chargepoint.com/mapCenter/${lat}/${lon}/18`
    : company === 'Tesla' ? `https://www.tesla.com/findus?bounds=${[lat + 0.003, lon + 0.004, lat - 0.003, lon - 0.004].map((n) => n.toFixed(4))}` // north, east, south, west
      : '';

/** The phone's exact place once it says, and Hackensack when it won't or hasn't yet (Jeff, Jan 1, 2027: "We need to use precise location"). */
function useStart(now: number) {
  const [here, setHere] = useState<Placed>(), [looking, setLooking] = useState(true), [attempt, setAttempt] = useState(0), [waited, setWaited] = useState(false);
  /** `quiet`: a look nobody asked for, the one a minute. It says nothing if the phone can't be found, and gives up. */
  const [settling, setSettling] = useState(false), [quiet, setQuiet] = useState(false);
  /** `best`: the surest fix of this look. `found` and `tried`: when the phone last said where it is, and when a quiet look last gave up. */
  const { phone, gps } = usePhoneFix(looking, now, attempt), best = useRef<Placed>(undefined), found = useRef(0), tried = useRef(0), on = useRef(looking);
  on.current = looking;
  useEffect(() => {
    if (!phone || !looking) return;
    const fix = { lat: phone.lat, lon: phone.lon, accuracyM: phone.accuracyM }, first = !best.current, sure = fix.accuracyM <= SURE_M;
    if (first || fix.accuracyM < best.current!.accuracyM) best.current = fix;
    // The first fix shows a list at once; after it only a sure one moves the list, so it moves once and not with every guess.
    if (first || sure) setHere(held => afterFix(held, fix));
    found.current = performance.now();
    if (sure) { best.current = undefined; setSettling(false); setLooking(false); } // the phone is sure: stop watching, which spares the battery
    else setSettling(true);
  }, [phone, looking]);
  useEffect(() => {
    if (!settling) return;
    // No sure fix came (indoors, or a computer): the surest one seen is the place, and the watch stops.
    const timer = setTimeout(() => {
      const fix = best.current;
      best.current = undefined;
      if (fix) setHere(held => afterFix(held, fix));
      setSettling(false);
      setLooking(false);
    }, SETTLE);
    return () => clearTimeout(timer);
  }, [settling]);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), PATIENCE);
    const back = () => { if (document.visibilityState === 'visible' && performance.now() - found.current > AWAY) { setQuiet(false); setLooking(true); } };
    // Only after a first fix: until then the first look is still on. A look already on stays as loud as it was.
    const again = setInterval(() => {
      if (document.visibilityState !== 'visible' || !found.current || performance.now() - Math.max(found.current, tried.current) < AGAIN) return;
      if (on.current) return;
      setQuiet(true);
      setLooking(true);
    }, AGAIN / 4);
    document.addEventListener('visibilitychange', back);
    return () => { clearTimeout(timer); clearInterval(again); document.removeEventListener('visibilitychange', back); };
  }, []);
  const why = gps === 'denied' ? s.off : gps === 'failed' || gps === 'unsupported' ? s.missed : undefined;
  // In a garage the phone can't be found: a look nobody asked for ends there, so the GPS rests and nothing is said about it.
  useEffect(() => {
    if (!looking || !quiet || !why) return;
    tried.current = performance.now();
    best.current = undefined;
    setSettling(false);
    setQuiet(false);
    setLooking(false);
  }, [looking, quiet, why]);
  const inside = here && chargerQuery({ ...here, miles: 10, leaveOutNyc: true, order: 'nearest' });
  const start = here ? inside ? here : HACKENSACK : why || waited ? HACKENSACK : undefined;
  return {
    start,
    said: here ? !inside ? `${s.outside} ${s.fromHackensack}` : looking && why && !quiet ? `${why} ${s.last}` : undefined : start && `${why ?? s.stillHere} ${s.fromHackensack}`,
    // A tap starts a look of its own: the wait for a sure fix begins again with its first one.
    look: () => { best.current = undefined; setSettling(false); setQuiet(false); setLooking(true); setAttempt(n => n + 1); },
  };
}

/** `from` is the exact place the drives were measured from, `block` the rounded one the lists were asked for. */
type Memory = { from: string; block: string; drives: Map<string, number>; answers: Map<string, Asked> };
/** `asked` is when the question left, to tell whether a change made here is in the answer. */
type Asked = { asked: number; answer: ChargerAnswer };
type Found = Asked & { drives: ReadonlyMap<string, number>; /** Drives are still on their way. */ measuring: boolean };

/** The stations for one question, with the drives. The last list stays, out of reach, until the next one is in. */
function useChargers(api: string, start: Spot | undefined, { miles, noNyc, order }: Settings, now: number, key: string | undefined) {
  const [found, setFound] = useState<Found>(), [trouble, setTrouble] = useState<'failed' | 'busy'>(), [ready, setReady] = useState(''), [again, setAgain] = useState(0);
  const query = start && chargerQuery({ ...start, miles, leaveOutNyc: noNyc, order, key }), hour = Math.floor(now / HOUR);
  const question = query ? JSON.stringify([query, hour]) : '', from = start ? `${start.lat},${start.lon}` : '', latest = useRef({ query, now, start });
  latest.current = { query, now, start };
  /** `shown`: the question whose list is on the screen. */
  const saved = useRef<Memory>(undefined), lastAsked = useRef(0), roads = useRef<Roads>(undefined), shown = useRef('');
  shown.current = ready;
  useEffect(() => { const open = roads.current = openRoads(); return () => { roads.current = undefined; open.close(); }; }, []);
  useEffect(() => {
    const { query, now, start } = latest.current;
    if (!query || !start) return;
    // The list is asked for from the place rounded to a block, which is all that leaves the phone; the drives are measured from the exact one.
    const block = { lat: query.lat, lon: query.lon }, at = `${block.lat},${block.lon}`, exact = { lat: start.lat, lon: start.lon }, stop = new AbortController();
    // Going back and forth between Cheapest and Nearest asks for nothing twice from the same place, and a surer fix on the same block
    // keeps its lists and measures the drives again.
    const memory: Memory = saved.current?.from === from ? saved.current
      : { from, block: at, drives: new Map(), answers: saved.current?.block === at ? saved.current.answers : new Map() };
    saved.current = memory;
    void (async () => {
      const asked = performance.now(), had = memory.answers.get(question), got = had ?? (lastAsked.current = asked, await askChargers(api, query, stop.signal));
      if (stop.signal.aborted) return;
      if (!got || got === 'busy') { setTrouble(got ?? 'failed'); setReady(question); return; }
      const known = 'answer' in got ? got : { asked, answer: got }, { answer } = known;
      // The key stopped working: its question comes back, so there is nothing to measure or keep.
      if (query.key && !answer.signedIn) { setFound({ ...known, drives: new Map(), measuring: false }); setTrouble(undefined); setReady(question); return; }
      memory.answers.set(question, known);
      const missing = answer.rows.filter(row => !memory.drives.has(row.id));
      const show = (more: ReadonlyMap<string, number>, measuring: boolean) => {
        clearTimeout(soon);
        for (const [id, drive] of more) memory.drives.set(id, drive);
        if (stop.signal.aborted) return;
        setFound({ ...known, drives: new Map(memory.drives), measuring });
        setTrouble(undefined);
        setReady(question);
      };
      // A list on the screen keeps its miles until the new ones are in: only a list not yet shown comes without them.
      const soon = missing.length && shown.current !== question ? setTimeout(show, SOON, new Map(), true) : undefined;
      show(missing.length ? await drivesTo(api, exact, block, missing, stop.signal, now, roads.current?.miles ?? (async () => []), more => show(more, true)) : new Map(), false);
    })();
    return () => stop.abort();
  }, [api, question, from, again]);
  const retry = () => { setReady(''); setAgain(n => n + 1); };
  return { found, trouble: ready === question ? trouble : undefined, waiting: ready !== question,retry,
    /** After a change sent at `sent`, so the next question brings the list as it is now. An answer still on its way goes into the old store, which nobody reads.
        True when a list was asked for while the change was on its way: it may be from before it, or have someone's newer one. */
    changed: (sent: number) => {
      if (saved.current) saved.current = { ...saved.current, answers: new Map() };
      return lastAsked.current >= sent;
    } };
}

/** What to call a place where only its name shows. */
const nameOf = ({ company, street, city }: Listed['row']) => [company, street, city].filter(Boolean).join(', ');

/** Stands where a card was just taken off, so a slip of the thumb is one tap to undo. It goes with the next list. */
function TakenOff({ place, back }: { place: string; back: () => Promise<string | undefined> }) {
  const [said, setSaid] = useState(''), button = useRef<HTMLButtonElement>(null);
  useEffect(() => button.current?.focus({ preventScroll: true }), []);
  return <li className="charge-gone"><p role="status">{s.isOff(place)}{said && ` ${said}`}</p><button type="button" ref={button} aria-label={`${s.putBack}: ${place}`} onClick={() => void back().then(why => setSaid(why ?? ''))}>{s.putBack}</button></li>;
}

/** `edit` only for someone signed in. */
function Station({ item: { row, cost, miles }, measuring, logo, edit }: { item: Listed; measuring: boolean; logo?: string; edit?: { yours?: SeenPrice; save: (price: Typed | undefined) => Promise<string | undefined>; takeOff: () => Promise<string | undefined> } }) {
  const [said, setSaid] = useState('');
  const address = [row.street, row.city].filter(Boolean).join(', '), page = pricePage(row);
  const live = page && <a className="charge-pill" href={page} target="_blank" rel="noreferrer" aria-label={s.liveAt(row.company)}>{s.live}</a>;
  return <li>
    <div className="charge-top">
      {logo ? <img className="charge-logo" src={`data:image/webp;base64,${logo}`} alt="" /> : <span className="charge-logo charge-letter" aria-hidden="true">{row.company[0]}</span>}
      <div><h2>{row.company}</h2><a className="charge-address" href={directions(row)} target="_blank" rel="noreferrer" aria-label={s.maps(address)}>{address}</a></div>
      {!row.nacs && <span className="charge-ccs">CCS</span>}
    </div>
    {row.closed && <p className="charge-closed">{s.closed}</p>}
    <details>
      <summary>
        <span className="charge-cost"><strong data-none={cost.rank === Infinity && !cost.unit} data-old={cost.aged}>{cost.big}</strong>{cost.unit}</span>{' '}
        {miles === undefined ? measuring ? <span><span aria-hidden="true">{s.soon}</span><span className="sr-only">{s.soonSaid}</span></span> : <span>{s.noMiles}</span> : <b>{miles.toFixed(1)} {s.roadMiles}</b>}{' '}
        <span className="charge-open">{s.details}</span>{' '}
        <span className="charge-note">{[s.chargers(row.stalls), row.kw && s.power(row.kw)].filter(Boolean).join(' / ')}{cost.updated && ' / '}<span className="charge-updated" data-old={cost.aged}>{cost.updated}</span></span>
      </summary>
      <dl className="charge-lines">{cost.lines.map(([name, says]) => <Fragment key={name}><dt>{name}</dt><dd>{says}</dd></Fragment>)}</dl>
      {edit ? <PriceForm station={row} yours={edit.yours} save={edit.save} beside={<>{live}<button type="button" className="charge-pill" aria-label={`${s.markOff}: ${nameOf(row)}`} onClick={() => void edit.takeOff().then(why => setSaid(why ?? ''))}>{s.markOff}</button></>} />
        : live && <div className="charge-acts">{live}</div>}
      <p className="charge-told" role="status">{said}</p>
    </details>
    <a className="charge-send" href={sendLink(row.id)} target="_blank" rel="noreferrer" aria-label={s.sendTo(`${row.company}, ${row.street}`)}>{s.send}</a>
  </li>;
}

const WHY = { key: s.signInEnded, gone: s.gone, invalid: s.refused, busy: s.busySave, failed: s.failedSave };
type Made<T> = Readonly<Record<string, { at: number; value: T | undefined }>>;
/** The list's own, with what this phone changed since the list was asked for. */
function withMade<T>(all: Record<string, T>, made: Made<T>, found: Asked | undefined): Record<string, T> {
  const out = { ...all };
  for (const [id, { at, value }] of Object.entries(made)) if (!found || at > found.asked) { if (value === undefined) delete out[id]; else out[id] = value; }
  return out;
}

/** Sign in to see the prices people here typed in, or go on as a guest. Asked before anything else, and the answer is kept on this phone. */
function WhoIsIt({ said, guest }: { said: string; guest: () => void }) {
  const [trouble, setTrouble] = useState(''), [leaving, setLeaving] = useState(false);
  // Coming Back from Google without signing in can bring this page back just as it was left.
  useEffect(() => { const back = () => setLeaving(false); window.addEventListener('pageshow', back); return () => window.removeEventListener('pageshow', back); }, []);
  const signIn = async () => {
    setLeaving(true);
    const page = await signInPage().catch(() => undefined);
    if (page) location.assign(page); else { setLeaving(false); setTrouble(s.cantKeep); }
  };
  return <div className="dash-panel charge-who">
    <p>{s.signInWhy}</p>
    <p role="status">{trouble || said}</p>
    <button type="button" className="charge-save" disabled={leaving} onClick={() => void signIn()}>{s.signIn}</button>
    <button type="button" onClick={guest}>{s.guest}</button>
  </div>;
}

/** A sign-in on its way. Kept outside the tab, so leaving Charge and coming back meanwhile still ends signed in. */
let signingIn: Promise<boolean> | undefined;
/** Fast chargers of every company near the phone, with what each costs right now (D132). Signed in with Google, with the prices people here typed in (D137). */
export function ChargeTab({ api, now }: { api: string; lang: Lang; now: number }) {
  const [me, setMe] = useState(who), [said, setSaid] = useState(''), [arriving, setArriving] = useState(() => hasCode() || !!signingIn);
  useEffect(() => {
    const code = takeCode();
    if (code) signingIn = finishSignIn(api, code).finally(() => { signingIn = undefined; });
    void signingIn?.then(ok => { const now = who(); setMe(ok || now.as === 'member' ? now : { as: 'ask' }); setSaid(ok ? '' : s.signInFailed); setArriving(false); });
  }, [api]);
  const ask = (why: string) => { setSaid(why); setMe({ as: 'ask' }); };
  return <div className="charge-tab" lang="en">
    <h1 className="sr-only">{s.title}</h1>
    {arriving ? <p className="dash-panel charge-said" role="status">{s.signingIn}</p>
      : me.as === 'ask' ? <WhoIsIt said={said} guest={() => { beGuest(); setMe({ as: 'guest' }); }} />
        : <Chargers api={api} now={now} memberKey={me.as === 'member' ? me.key : undefined} leave={() => { if (me.as === 'member') void signOut(api, me.key); else forgetKey(); ask(''); }} ended={() => { forgetKey(); ask(s.signInEnded); }} />}
  </div>;
}

/** `leave` signs out, or takes a guest back to the question. `ended` is for a key that no longer works. */
function Chargers({ api, now, memberKey, leave, ended }: { api: string; now: number; memberKey: string | undefined; leave: () => void; ended: () => void }) {
  const [settings, setSettings] = useState(kept), [open, setOpen] = useState(false), [shown, setShown] = useState(PAGE), [logos, setLogos] = useState<ReadonlyMap<string, string>>(new Map());
  const { start, said, look } = useStart(now), { found, trouble, waiting, retry, changed: listChanged } = useChargers(api, start, settings, now, memberKey);
  // The key it was asked with is not one any more: signed out everywhere, or 90 days old.
  const over = !!memberKey && !!found && !found.answer.signedIn;
  useEffect(() => { if (over) ended(); }, [over]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { let on = true; import('./logos.json').then(({ default: all }) => { if (on) setLogos(new Map(Object.entries(all))); }, () => undefined); return () => { on = false; }; }, []);
  const change = (next: Partial<Settings>) => {
    const all = { ...settings, ...next };
    setSettings(all);
    setShown(PAGE);
    try { localStorage.setItem(KEPT, JSON.stringify(all)); } catch { /* Not kept: the choice still holds until Dale closes. */ }
  };
  // One list for everybody, kept by Dale Drive. What this phone changes shows at once, until an answer asked for later has it too.
  const [prices, setPrices] = useState<Made<SeenPrice>>({}), [marks, setMarks] = useState<Made<string>>({});
  const yours = useMemo(() => withMade(Object.fromEntries((found?.answer.rows ?? []).flatMap(({ id, mine }) => mine ? [[id, mine]] : [])), prices, found), [found, prices]);
  const off = useMemo(() => withMade(Object.fromEntries((found?.answer.off ?? []).map(({ id, name }) => [id, name])), marks, found), [found, marks]);
  const send = async (change: Change, show?: (at: number, changed: Changed & { ok: true }) => void): Promise<Changed> => {
    const sent = performance.now(), changed = await sendChange(api, { key: memberKey ?? '', ...change });
    if (!changed.ok) { if (changed.why === 'key') ended(); return changed; }
    show?.(performance.now(), changed);
    if (listChanged(sent) && show) retry();
    return changed;
  };
  const why = (changed: Changed) => changed.ok ? undefined : WHY[changed.why];
  const save = async (id: string, price: Typed | undefined) => {
    return why(await send({ id, price: price ?? null }, (at, { mine }) => setPrices(all => ({ ...all, [id]: { at, value: mine } }))));
  };
  const gear = useRef<HTMLButtonElement>(null);
  // One at a time for each place, or a slow answer to a second tap could undo a newer mark here.
  const marking = useRef(new Set<string>());
  const mark = async (id: string, name: string | undefined) => {
    if (marking.current.has(id)) return undefined;
    marking.current.add(id);
    const changed = await send({ id, off: name !== undefined }, at => setMarks(all => ({ ...all, [id]: { at, value: name } })));
    marking.current.delete(id);
    return why(changed);
  };
  const [offSaid, setOffSaid] = useState(''), [waitingHere, setWaitingHere] = useState(() => memberKey ? leftovers() : []), [shareSaid, setShareSaid] = useState(''), [sharing, setSharing] = useState(false), [refused, setRefused] = useState<Change[]>([]);
  const putBack = async (id: string) => {
    if (marking.current.has(id)) return;
    const said = await mark(id, undefined);
    setOffSaid(said ?? '');
    if (said) return;
    gear.current?.focus();
    if (!found?.answer.rows.some(row => row.id === id)) retry(); // its card isn't here until the list is asked for again
  };
  /** Prices and marks this phone kept to itself before there was one list. One the list took is let go here, and so is a mark on a place the list no longer has, which doesn't show anyway. The rest are offered again, and a price the list refused can be removed. */
  const share = async () => {
    setSharing(true); setShareSaid('');
    let shared = false;
    const no: Change[] = [];
    for (const change of waitingHere) {
      const changed = await send(change);
      if (changed.ok) { dropLeftover(change); shared = true; continue; }
      if (changed.why === 'gone' && 'off' in change) { dropLeftover(change); continue; }
      setShareSaid(why(changed)!);
      if (changed.why !== 'gone' && changed.why !== 'invalid') break;
      no.push(change);
    }
    setSharing(false); setRefused(no); setWaitingHere(leftovers());
    if (shared) retry();
  };
  const removeRefused = () => { refused.forEach(dropLeftover); setRefused([]); setShareSaid(''); setWaitingHere(leftovers()); gear.current?.focus(); };
  const clock = easternClock(now), { miles, order, noNyc, account } = settings;
  // Prices change on the minute, so the list is worked out again then and not on every tick.
  // A price just saved changes its card and not the order, which follows with the next list; drives still coming in are not one.
  const placed = useMemo(() => ({ yours, off }), [found?.answer, miles, order]);
  // One just marked as not available leaves a line with Put back in its place until then.
  const list = useMemo(() => found && listed(found.answer.rows.filter(({ id }) => !(off[id] && placed.off[id])), found.drives, { miles, order }, now, yours, placed.yours, account, found.measuring), [found, miles, order, clock, yours, off, placed, account]);
  const left = list?.filter(({ row }) => !off[row.id]).length ?? 0;
  const status = !start ? s.finding : waiting ? s.measuring : trouble ? undefined : list && (left ? s.found(left) : s.none(miles, miles === LIMITS.at(-1), noNyc));
  return <>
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
        <label><input type="checkbox" checked={account} onChange={e => change({ account: e.target.checked })} />{s.account}</label>
        <label>{s.within}<select value={miles} onChange={e => change({ miles: Number(e.target.value) })}>{LIMITS.map(n => <option key={n} value={n}>{s.limit(n)}</option>)}</select></label>
        <button type="button" onClick={look}>{s.here}</button>
        <button type="button" onClick={leave}>{memberKey ? s.signOut : s.signIn}</button>
        {Object.keys(off).length > 0 && <section className="charge-offs" aria-label={s.offTitle}><h2>{s.offTitle}</h2><ul role="list">
          {Object.entries(off).map(([id, name]) => <li key={id}>{name}<button type="button" aria-label={`${s.putBack}: ${name}`} onClick={() => void putBack(id)}>{s.putBack}</button></li>)}
        </ul><p role="status">{offSaid}</p></section>}
      </div>
    </div>
    {said && <div className="dash-panel charge-said"><p role="status">{said}</p>{!open && <button type="button" onClick={look}>{s.here}</button>}</div>}
    {waitingHere.length > 0 && <div className="dash-panel charge-trouble"><p role="status">{s.leftover(waitingHere.length)}{shareSaid && ` ${shareSaid}`}</p><button type="button" disabled={sharing} onClick={() => void share()}>{s.share}</button>{refused.length > 0 && <button type="button" disabled={sharing} onClick={removeRefused}>{s.removeRefused}</button>}</div>}
    {/* The count is for screen readers; the cards say it to everyone else. */}
    <p className={!status || (start && !waiting && list?.length) ? 'sr-only' : 'dash-panel charge-said'} role="status">{status}</p>
    {trouble && <div className="dash-panel charge-trouble" role="status"><p>{trouble === 'busy' ? s.busy : s.failed}</p><button type="button" onClick={retry}>{s.retry}</button></div>}
    {list && !trouble && <>
      {!waiting && !found!.measuring && list.some(item => item.miles === undefined) && <div className="dash-panel charge-trouble" role="status"><p>{s.someMissing}</p><button type="button" onClick={retry}>{s.retry}</button></div>}
      <ul className="charge-list" role="list" inert={waiting}>{list.slice(0, shown).map(item => off[item.row.id]
        ? <TakenOff key={item.row.id} place={off[item.row.id]!} back={() => mark(item.row.id, undefined)} />
        : <Station key={item.row.id} item={item} measuring={found!.measuring} logo={logos.get(item.row.company)} edit={memberKey ? { yours: yours[item.row.id], save: price => save(item.row.id, price), takeOff: () => mark(item.row.id, nameOf(item.row)) } : undefined} />)}</ul>
      {list.length > shown && !waiting && <button type="button" className="charge-more" onClick={() => setShown(shown + PAGE)}>{s.more}</button>}
      <p className="dash-panel charge-credits">{s.about}{s.read(formatTime12(found!.answer.at, 'America/New_York'))}<a href="https://dcfctracker.com" target="_blank" rel="noreferrer">DCFC Tracker</a>. {s.drives}<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">{s.osm}</a>{s.by}<a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noreferrer">FOSSGIS</a>. <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">{s.fix}</a>. {s.logos}</p>
    </>}
  </>;
}
