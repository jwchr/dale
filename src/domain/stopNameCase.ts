const acronyms = new Set([
  'NJ', 'NY', 'NYC', 'US', 'USA', 'PABT', 'GWB', 'NJT', 'NJTP', 'JFK', 'MSG', 'PATH', 'II', 'III', 'IV',
  'VA', 'NE', 'NW', 'SE', 'SW', 'YMCA', 'CVS', 'HS', 'PO', 'TV', 'RR', 'ABC',
]);
const smallWords = new Set(['AT', 'OF', 'THE', 'AND', 'TO', 'ON', 'IN', 'BY', 'FOR']);

export function stopNameCase(name: string): string {
  if (/\p{Ll}/u.test(name)) return name;

  let firstWord = true;
  // Match each part without consuming its separators or surrounding punctuation.
  return name.replace(/[\p{L}\p{N}](?:[^\s/()&.'-]*[\p{L}\p{N}\p{M}])?/gu, (word) => {
    const lowercaseWholeWord = (!firstWord && smallWords.has(word)) || /^\d+(?:ST|ND|RD|TH)$/.test(word);
    firstWord = false;
    if (acronyms.has(word)) return word;

    return word.replace(/\p{Uppercase}/gu, (letter, index: number) => {
      if (index === 0 && !lowercaseWholeWord) return letter;
      const lower = letter.toLowerCase();
      // Some Unicode case mappings expand or fail to round-trip.
      return lower.length === letter.length && lower.toUpperCase() === letter.toUpperCase() ? lower : letter;
    });
  });
}
