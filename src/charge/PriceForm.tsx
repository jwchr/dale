import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Charger } from '../domain/chargers';
import { chargeStrings as s } from './chargeStrings';
import { pricedPer, typedPrice, type Typed, type YourPrice } from './yourPrices';

/** Under Details: type the price you saw there. `save` says whether the phone kept it. */
export function PriceForm({ row, yours, save }: { row: Charger; yours?: YourPrice; save: (price: Typed | undefined) => boolean }) {
  const [open, setOpen] = useState(false), [text, setText] = useState(''), [said, setSaid] = useState(''), [wrong, setWrong] = useState(false);
  const field = useRef<HTMLInputElement>(null), opener = useRef<HTMLButtonElement>(null), was = useRef(false), per = pricedPer(row), help = `charge-said-${row.id}`;
  // The keyboard goes where the tap leads: into the box, and back to the line that opened it.
  useEffect(() => { if (open !== was.current) (open ? field : opener).current?.focus(); was.current = open; }, [open]);
  const done = (price: Typed | undefined) => { setSaid(save(price) ? price ? s.saved : s.removed : s.notKept); setWrong(false); setOpen(false); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const price = typedPrice(text);
    if (price === undefined) { setSaid(s.typeLike); setWrong(true); field.current?.focus(); } else done({ price, per });
  };
  const place = `${row.company}, ${row.street}`, label = yours ? s.changeYours : s.enterYours;
  return <>
    {open ? <form className="charge-mine" onSubmit={submit} noValidate>
      <label>{s.priceSeen}<span><span aria-hidden="true">$</span><input ref={field} type="text" inputMode="decimal" autoComplete="off" maxLength={7} placeholder="0.45" value={text} aria-invalid={wrong} aria-describedby={help} onChange={e => setText(e.target.value)} />{per === 'min' ? s.perMinuteLong : s.perKwhLong}</span></label>
      <div><button type="submit" className="charge-save">{s.save}</button><button type="button" onClick={() => { setSaid(''); setWrong(false); setOpen(false); }}>{s.cancel}</button>{yours && <button type="button" onClick={() => done(undefined)}>{s.remove}</button>}</div>
    </form> : <button type="button" ref={opener} className="charge-enter" aria-label={`${label}: ${place}`} onClick={() => { setText(yours?.per === per ? yours.price.toFixed(2) : ''); setSaid(''); setOpen(true); }}>{label}</button>}
    <p id={help} className="charge-told" data-wrong={wrong} role="status">{said}</p>
  </>;
}
