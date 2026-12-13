const acronyms = new Set([
  'NJ', 'NY', 'NYC', 'US', 'USA', 'PABT', 'GWB', 'NJT', 'NJTP', 'JFK', 'MSG', 'PATH', 'II', 'III', 'IV',
  'VA', 'NE', 'NW', 'SE', 'SW', 'YMCA', 'CVS', 'HS', 'PO', 'TV', 'RR', 'ABC',
]);
const smallWords = new Set(['AT', 'OF', 'THE', 'AND', 'TO', 'ON', 'IN', 'BY', 'FOR']);

export function stopNameCase(name: string): string {
  if (/\p{Ll}/u.test(name)) return name;
  let firstWord = true;
  // A word is a run of letters and digits; any other character (space, comma, colon, slash, apostrophe) ends it, so
  // "NJ,NY" keeps both acronyms and "O'NEIL" reads O'Neil (Neon review of #458).
  return name.replace(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu, (word, offset: number, whole: string) => {
    const possessive = word === 'S' && /\p{L}{2}['\u2019]$/u.test(whole.slice(0, offset));
    const lowercaseWholeWord = possessive || (!firstWord && smallWords.has(word)) || /^\d+(?:ST|ND|RD|TH)$/.test(word);
    firstWord = false;
    if (acronyms.has(word)) return word;
    return word.replace(/\p{Uppercase}/gu, (letter, index: number) => {
      if (index === 0 && !lowercaseWholeWord) return letter;
      const lower = letter.toLowerCase();
      return lower.length === letter.length && lower.toUpperCase() === letter.toUpperCase() ? lower : letter;
    });
  });
}
