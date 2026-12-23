type RailLine = { readonly code: string; readonly name: string; readonly color: string };

// NJ Transit rail GTFS routes.txt, dated 2026-12-11. Commuter rail only.
const RAIL_LINES = new Map<string, RailLine>([
  ['1', { code: 'ATLC', name: 'Atlantic City Rail Line', color: '#075AAA' }],
  ['2', { code: 'BNTN', name: 'Montclair-Boonton Line', color: '#E66859' }],
  ['3', { code: 'BNTNM', name: 'Montclair-Boonton Line', color: '#E66859' }],
  ['5', { code: 'MNBN', name: 'Main/Bergen County Line', color: '#FFD411' }],
  ['6', { code: 'MNBNP', name: 'Port Jervis Line', color: '#FFD411' }],
  ['7', { code: 'MNE', name: 'Morris & Essex Line', color: '#08A652' }],
  ['8', { code: 'MNEG', name: 'Gladstone Branch', color: '#A4C9AA' }],
  ['9', { code: 'MRL', name: 'Meadowlands Rail Line', color: '#C1AA72' }],
  ['10', { code: 'NEC', name: 'Northeast Corridor', color: '#DD3439' }],
  ['11', { code: 'NJCL', name: 'North Jersey Coast Line', color: '#03A3DF' }],
  ['12', { code: 'NJCLL', name: 'North Jersey Coast Line', color: '#03A3DF' }],
  ['14', { code: 'PASC', name: 'Pascack Valley Line', color: '#94219A' }],
  ['15', { code: 'PRIN', name: 'Princeton Shuttle', color: '#DD3439' }],
  ['16', { code: 'RARV', name: 'Raritan Valley Line', color: '#F2A537' }],
]);

const byCode = new Map<string, RailLine>(Array.from(RAIL_LINES.values(), line => [line.code, line]));

export const railLineById = (id: string) => RAIL_LINES.get(id);
export const railLineByCode = (code: string) => byCode.get(code);
export const railLines = (): readonly RailLine[] => Array.from(RAIL_LINES.values());

const luminance = (color: string) => {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio between two #rrggbb colors. */
export const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};
/** Navy or white lettering, whichever reads better on this badge color. */
export const inkOn = (color: string) => contrast('#14213d', color) >= contrast('#ffffff', color) ? '#14213d' : '#ffffff';
