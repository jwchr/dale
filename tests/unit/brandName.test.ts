import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

// Jeff, Dec 29, 2026: "Dale should have an exclamation mark after every time we see it. It's part of the brand." (D140)
test('the name is written "Dale!" wherever a rider can read it', () => {
  const files = [...readdirSync('src', { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name)).map(name => `src/${name}`),
    'index.html', 'public/manifest.webmanifest', 'public/owner-keys.html', 'public/bring.html', 'public/sw.js'];
  expect(files.length).toBeGreaterThan(100);
  const plain = files.flatMap(file => readFileSync(file, 'utf8')
    // Comments may say Dale. A "//" inside a web address is not a comment.
    .replace(/\/\*[^]*?\*\//g, text => text.replace(/[^\n]/g, '')).replace(/<!--[^]*?-->/g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    // Dale Drive is another app; the calendar's producer code is not shown to anyone.
    .split('\n').flatMap((line, i) => (/(?<!\/\/)\bDale\b(?!!| Drive\b)/.test(line) ? [`${file}:${i + 1}: ${line.trim().slice(0, 120)}`] : [])));
  expect(plain).toEqual([]);
});
