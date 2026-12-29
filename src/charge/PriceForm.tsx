import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { MOST_PARTS, type Charge, type Charger, type SeenPrice, type Typed, type Unit } from '../domain/chargers';
import { POINT } from './chargeList';
import { chargeStrings as s } from './chargeStrings';
import { readForm, type Box, type FormText, type Row } from './yourPrices';

type Field = 'power' | 'session';
/** `id` keeps a row's boxes its own when one above it goes. */
type Text = Omit<FormText, Field> & Record<Field, (Row & { id: number })[]>;
const UNITS: Unit[] = ['kWh', 'hour', 'min', 'flat'], TITLE = { power: s.electricity, session: s.session };
let made = 0;
const row = (unit: Unit, from = ''): Text[Field][number] => ({ id: ++made, rate: '', unit, from, to: '' });
const cents = (n: number | undefined) => n?.toFixed(2) ?? '';
function textOf(yours: SeenPrice | undefined): Text {
  const rows = (list: Charge[] | undefined, unit: Unit) => list?.map(x => ({ id: ++made, rate: cents(x.rate), unit: x.unit, from: x.hours?.[0] ?? '', to: x.hours?.[1] ?? '' })) ?? [row(unit)];
  return { power: rows(yours?.power, 'kWh'), session: rows(yours?.session, 'min'), connect: cents(yours?.connect), member: cents(yours?.member) };
}

/** Under Details: type the price you saw there, its fees, and the hours each counts. `save` says why it wasn't saved, or nothing. `beside` shares the line with the button that opens it. */
export function PriceForm({ station, yours, save, beside }: { station: Charger; yours?: SeenPrice; save: (price: Typed | undefined) => Promise<string | undefined>; beside: ReactNode }) {
  const [open, setOpen] = useState(false), [text, setAll] = useState(() => textOf(undefined)), [said, setSaid] = useState(''), [wrong, setWrong] = useState<Box>(), [saving, setSaving] = useState(false);
  const form = useRef<HTMLFormElement>(null), opener = useRef<HTMLButtonElement>(null), was = useRef(false), next = useRef<string>(undefined), help = useId(), point = station.company === POINT;
  const focus = (what: string) => form.current?.querySelector<HTMLElement>(`[data-box="${what}"]`)?.focus();
  // The keyboard goes where the tap leads: into the first box, and back to the button that opened it.
  useEffect(() => { if (open !== was.current) { if (open) focus('power-0-rate'); else opener.current?.focus(); } was.current = open; }, [open]);
  useEffect(() => { if (next.current) focus(next.current); next.current = undefined; }, [text]);
  // What is on its way stays as it is: the form closes on it. Boxes keep the keyboard, which turning them off would lose.
  const setText = (to: Text) => { if (saving) next.current = undefined; else setAll(to); };
  const start = () => { setAll(textOf(yours)); setSaid(''); setOpen(true); };
  const close = (why: string) => { setSaid(why); setWrong(undefined); setOpen(false); };
  const done = async (price: Typed | undefined) => {
    setWrong(undefined); setSaid(s.saving); setSaving(true);
    const why = await save(price);
    setSaving(false);
    if (why) setSaid(why); else close(price ? s.saved : s.removed);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const read = readForm(text);
    if ('price' in read) void done(read.price); else { setSaid(read.why); setWrong(read.ask); focus(read.ask); }
  };
  const change = (name: Field, i: number, patch: Partial<Row>) => setText({ ...text, [name]: text[name].map((x, n) => n === i ? { ...x, ...patch } : x) });
  const box = (name: Box) => ({ 'data-box': name, 'aria-invalid': wrong === name, 'aria-describedby': help });
  const money = { type: 'text', inputMode: 'decimal', autoComplete: 'off', maxLength: 7 } as const;
  // Each part of the day has its own price and hours. The next one most likely starts where the last one ends, and is charged the same way.
  const add = (name: Field) => { const last = text[name].at(-1)!; next.current = `${name}-${text[name].length}-rate`; setText({ ...text, [name]: [...text[name], row(last.unit, last.to)] }); };
  const less = (name: Field, i: number) => { next.current = `${name}-add`; setWrong(undefined); setText({ ...text, [name]: text[name].filter((_, n) => n !== i) }); };
  const part = (name: Field) => <fieldset><legend>{TITLE[name]}</legend>
    {text[name].map((x, i) => {
      const of = TITLE[name] + (i ? ` ${i + 1}` : '');
      return <div className="charge-row" key={x.id}>
        <div className="charge-amount">
          <label><span aria-hidden="true">$</span><input {...box(`${name}-${i}-rate`)} {...money} aria-label={s.price(of)} value={x.rate} onChange={e => change(name, i, { rate: e.target.value })} /></label>
          <div className="charge-units" role="radiogroup" aria-label={s.chargedPer(of)}>{UNITS.map(unit => <label key={unit}><input type="radio" name={`${help}-${x.id}`} checked={x.unit === unit} onChange={() => change(name, i, { unit })} />{s.unitNames[unit]}</label>)}</div>
        </div>
        <div className="charge-hours">{(['from', 'to'] as const).map(end => <label key={end}>{s[end]}<input {...box(`${name}-${i}-${end}`)} type="time" aria-label={`${of} ${s[end]}`} value={x[end]} onChange={e => change(name, i, { [end]: e.target.value })} /></label>)}</div>
        {text[name].length > 1 && <button type="button" className="charge-pill" aria-label={s.less(of)} onClick={() => less(name, i)}>{s.lessHours}</button>}
      </div>;
    })}
    <small>{s.noTimes}</small>
    {/* Only out of reach at the most there can be, so the keyboard never loses its place. */}
    <button type="button" className="charge-pill" data-box={`${name}-add`} aria-disabled={text[name].length >= MOST_PARTS} aria-label={`${s.addHours}: ${TITLE[name]}`} onClick={() => { if (text[name].length < MOST_PARTS) add(name); }}>{s.addHours}</button>
  </fieldset>;
  const fee = (name: 'connect' | 'member', words: string, like?: string) => <label><span aria-hidden="true">$</span><input {...box(name)} {...money} aria-label={`${s.connection} ${words}`} placeholder={like} value={text[name]} onChange={e => setText({ ...text, [name]: e.target.value })} />{words}</label>;
  return <>
    <div className="charge-acts">{beside}{!open && <button type="button" ref={opener} className="charge-pill" aria-label={`${s.editPrice}: ${station.company}, ${station.street}`} onClick={start}>{s.edit}</button>}</div>
    {open && <form ref={form} className="charge-mine" onSubmit={submit} noValidate>
      {part('power')}
      <fieldset><legend>{s.connection}</legend>{point ? <>{fee('connect', s.noAccount, '0.99')}{fee('member', s.withAccount, '0.49')}</> : fee('connect', s.flatFee)}</fieldset>
      {part('session')}
      <div className="charge-ends"><button type="submit" className="charge-save" disabled={saving}>{s.save}</button><button type="button" disabled={saving} onClick={() => close('')}>{s.cancel}</button>{yours && <button type="button" disabled={saving} onClick={() => void done(undefined)}>{s.remove}</button>}</div>
    </form>}
    <p id={help} className="charge-told" data-wrong={!!wrong} role="status">{said}</p>
  </>;
}
