import { expect, it } from 'vitest';
import { saveRefused, setItemNoted } from '../../src/ui/phoneSave';

it('remembers a refused save until that same thing saves again', () => {
  let full = true;
  const storage = { setItem: () => { if (full) throw new DOMException('full', 'QuotaExceededError'); } };
  expect(saveRefused()).toBe(false);
  expect(() => setItemNoted(storage, 'settings', '1')).toThrow('full');
  expect(() => setItemNoted(storage, 'ride', '1')).toThrow('full');
  full = false;
  setItemNoted(storage, 'other', '1');
  setItemNoted(storage, 'ride', '1');
  expect(saveRefused()).toBe(true); // the settings are still not saved
  setItemNoted(storage, 'settings', '1');
  expect(saveRefused()).toBe(false);
});
