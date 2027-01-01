import { TERMINAL_PARTS, YESTERDAY_ROUTES, type TerminalStats } from '../domain/stats';
import { strings, type Lang } from './i18n';

/** How late each line's buses really reach Port Authority, in the two rush hours and between them (Jeff, Jan 1, 2027). */
export function TerminalLate({ data, lang, date }: { data: TerminalStats; lang: Lang; date: (day: string) => string }) {
  const s = strings[lang].stats.terminal, lines = YESTERDAY_ROUTES.filter(route => TERMINAL_PARTS.some(part => data.routes[route][part]));
  return <section className="card sm-section" aria-labelledby="sm-terminal">
    <h3 id="sm-terminal">{s.title}</h3>
    <p className="small muted">{s.about}</p>
    <div className="sm-terminal-wrap"><table className="sm-table sm-terminal">
      <thead><tr><th scope="col">{s.line}</th>{TERMINAL_PARTS.map(part => <th key={part} scope="col">{s.parts[part]}<span className="small muted">{s.hours[part]}</span></th>)}</tr></thead>
      <tbody>{lines.map(route => <tr key={route}><th scope="row">{route}</th>{TERMINAL_PARTS.map(part => {
        const one = data.routes[route][part];
        return <td key={part} data-label={s.hours[part] ? `${s.parts[part]}, ${s.hours[part]}` : s.parts[part]} data-late={one ? one.usual >= 10 ? 'very' : one.usual > 1 ? 'late' : 'ok' : undefined}>{one ? s.usual(one.usual) : <span className="muted">{s.none}</span>}</td>;
      })}</tr>)}</tbody>
    </table></div>
    <p className="sm-src">{s.source(data.days, date(data.from), date(data.to))}</p>
  </section>;
}
