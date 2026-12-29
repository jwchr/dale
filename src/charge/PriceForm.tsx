import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Charger } from '../domain/chargers';
import { chargeStrings as s } from './chargeStrings';
import { HIGHEST_SESSION, typedPrice, type Typed, type YourPrice } from './yourPrices';

const BOXES = [['kwh', s.perKwhLong], ['session', s.sessionLong], ['min', s.perMinuteLong]] as const;
type Box = typeof BOXES[number][0];
const EMPTY: Record<Box, string> = { kwh: '', session: '', min: '' };

/** Under Details: type the price you saw there, and its fees. `save` says whether the phone kept it. */
export function PriceForm({ row, yours, save }: { row: Charger; yours?: YourPrice; save: (price: Typed | undefined) => boolean }) {
  const [open, setOpen] = useState(false), [text, setText] = useState(EMPTY), [said, setSaid] = useState(''), [wrong, setWrong] = useState<Box>();
  const form = useRef<HTMLFormElement>(null), opener = useRef<HTMLButtonElement>(null), was = useRef(false), help = `charge-said-${row.id}`;
  const box = (name: Box) => form.current?.querySelector<HTMLInputElement>(`[name=${name}]`);
  // The keyboard goes where the tap leads: into the first box, and back to the line that opened it.
  useEffect(() => { if (open !== was.current) (open ? box('kwh') : opener.current)?.focus(); was.current = open; }, [open]);
  const start = () => {
    const cents = (n: number | undefined) => n?.toFixed(2) ?? '';
    setText(yours ? { kwh: yours.per === 'kWh' ? cents(yours.price) : '', session: cents(yours.session), min: cents(yours.per === 'min' ? yours.price : yours.min) } : EMPTY);
    setSaid(''); setOpen(true);
  };
  const close = (why: string) => { setSaid(why); setWrong(undefined); setOpen(false); };
  const done = (price: Typed | undefined) => close(save(price) ? price ? s.saved : s.removed : s.notKept);
  const ask = (name: Box, why: string) => { setSaid(why); setWrong(name); box(name)?.focus(); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const typed: Partial<Record<Box, number>> = {};
    for (const [name] of BOXES) {
      if (!text[name].trim()) continue;
      const price = typedPrice(text[name], name === 'session' ? HIGHEST_SESSION : undefined);
      if (price === undefined) return ask(name, s.typeLike);
      typed[name] = price;
    }
    const { kwh, session, min } = typed, fee = session !== undefined && { session };
    if (kwh !== undefined) done({ price: kwh, per: 'kWh', ...fee, ...(min !== undefined && { min }) });
    // By the minute alone is a price only where the list has none per kWh. Elsewhere it is a fee on top of one.
    else if (min !== undefined && row.price === null) done({ price: min, per: 'min', ...fee });
    else ask('kwh', row.price === null ? s.needsOne : s.needsKwh);
  };
  const label = yours ? s.changeYours : s.enterYours;
  return <>
    {open ? <form ref={form} className="charge-mine" onSubmit={submit} noValidate>
      <fieldset><legend>{s.priceSeen}</legend>
        {BOXES.map(([name, words]) => <label key={name}><span aria-hidden="true">$</span><input name={name} type="text" inputMode="decimal" autoComplete="off" maxLength={7} placeholder={name === 'kwh' ? '0.45' : undefined} value={text[name]} aria-invalid={wrong === name} aria-describedby={help} onChange={e => setText({ ...text, [name]: e.target.value })} />{words}</label>)}
      </fieldset>
      <div><button type="submit" className="charge-save">{s.save}</button><button type="button" onClick={() => close('')}>{s.cancel}</button>{yours && <button type="button" onClick={() => done(undefined)}>{s.remove}</button>}</div>
    </form> : <button type="button" ref={opener} className="charge-enter" aria-label={`${label}: ${row.company}, ${row.street}`} onClick={start}>{label}</button>}
    <p id={help} className="charge-told" data-wrong={!!wrong} role="status">{said}</p>
  </>;
}
