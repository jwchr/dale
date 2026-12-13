import { describe, expect, it } from 'vitest';
import { localizeStopDirection, stripStopDirection } from '../../src/domain/stopDirection';
import { searchStops } from '../../src/domain/direction';
import { displayStopName, strings } from '../../src/ui/i18n';
import type { Dataset, Stop } from '../../src/domain/types';

const stop = (name: string, id = 'N1'): Stop => ({ id, name, lat: 40.9, lon: -74 } as Stop);

describe('stop direction endings', () => {
  it('shows printed stop names going toward New York in Spanish', () => {
    const s = stop('Westwood - Broadway at Irvington St. (to New York)');
    expect(displayStopName(s, strings.es)).toBe('Westwood - Broadway at Irvington St. (hacia Nueva York)');
    expect(displayStopName(s, strings.en)).toBe('Westwood - Broadway at Irvington St. (to New York)');
  });

  it('keeps the town name and translates only the word "to" for other directions', () => {
    expect(displayStopName(stop('Hillsdale - Broadway at Hillsdale Ave. (to Westwood)'), strings.es))
      .toBe('Hillsdale - Broadway at Hillsdale Ave. (hacia Westwood)');
    expect(displayStopName(stop('Maple Ave & Main St (to NYC)'), strings.es)).toBe('Maple Ave & Main St (hacia Nueva York)');
  });

  it('leaves names without a direction ending and other parentheses alone', () => {
    expect(displayStopName(stop('River Edge (Kinderkamack Rd) - Main St'), strings.es)).toBe('River Edge (Kinderkamack Rd) - Main St');
    expect(localizeStopDirection('A (to B) - C', strings.es.stopToward)).toBe('A (to B) - C');
  });

  it('drops the ending in either language where only the stop is shown', () => {
    expect(stripStopDirection('Westwood - Broadway (to New York)')).toBe('Westwood - Broadway');
    expect(stripStopDirection('Westwood - Broadway (hacia Nueva York)')).toBe('Westwood - Broadway');
    expect(stripStopDirection('Teaneck (Cedar Lane) - Queen Anne Rd')).toBe('Teaneck (Cedar Lane) - Queen Anne Rd');
  });

  it('ranks the plain match first when searching with Spanish labels', () => {
    const ds = { stops: [stop('Hillsdale - Broadway (to Westwood)', 'W1'), stop('Westwood - Broadway (to New York)', 'N1')] } as unknown as Dataset;
    const found = searchStops(ds, 'westwood', 20, (s) => displayStopName(s, strings.es));
    expect(found.map((s) => s.id)).toEqual(['N1', 'W1']);
  });
});
