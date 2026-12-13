import { expect, it } from 'vitest';
import { strings } from '../../src/ui/i18n';
import { rescueStrings } from '../../src/ui/rescueStrings';

// Spanish 12-hour times end with "p. m." or "p.m."; a sentence ending on one must not add a second period.
it.each(['7:51 p.m.', '7:51 p. m.', '1:05 a. m.'])('Spanish sentences ending on %s have no double period', time => {
  const es = strings.es;
  for (const text of [
    es.live.rows.notStarted(time),
    rescueStrings.es.savedCopy(time),
    es.boarding.serves('MAIN ST', time),
    es.progress.fromTap('MAIN ST', time),
  ]) {
    expect(text).not.toMatch(/\.\.$/);
    expect(text.endsWith('.')).toBe(true);
  }
  expect(strings.en.live.rows.notStarted('7:51 PM')).toBe('No live estimate yet. Scheduled to start its route at 7:51 PM.');
});
