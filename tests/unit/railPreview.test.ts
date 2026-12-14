import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RailPreview } from '../../src/ui/RailPreview';
import { strings } from '../../src/ui/i18n';
import { railEs } from '../../src/ui/railStrings';

describe('RailPreview sample clocks', () => {
  it('uses the Spanish 12-hour style in Spanish', () => {
    const html = renderToStaticMarkup(createElement(RailPreview, { station: 'anderson', direction: 'outbound', t: strings.es, lang: 'es' }));
    expect(html).toMatch(/\d{1,2}:\d{2}\s?[ap]\.\s?m\./);
    expect(html).not.toMatch(/\d{1,2}:\d{2}\s?[AP]M/);
  });

  it('keeps AM and PM in English', () => {
    const html = renderToStaticMarkup(createElement(RailPreview, { station: 'anderson', direction: 'outbound', t: strings.en, lang: 'en' }));
    expect(html).toMatch(/\d{1,2}:\d{2}\s?[AP]M/);
  });
  it('ends the Spanish connection sentence with one period after "a. m."', () => {
    const text = railEs.connection('6:09 a. m.', '6:16 a. m.', 7);
    expect(text).toContain('sale a las 6:16 a. m. 7 min');
    expect(text).not.toMatch(/\.\./);
  });
});
