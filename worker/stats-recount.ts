/** Whole days counted again from the saved originals on Dec 27, 2026, by a separate program: every New Jersey bus seen from
 *  3 AM to 3 AM Eastern, and the miles between its positions, with the same rules as worker/stats-tally.ts.
 *  Stats began on Dec 8, 2026 and lost places between saves until about Dec 23, so it had no row, too few miles or a partial
 *  day for most of these: Dec 24 with 247,739 miles stood as the record, though Nov 30 held 260,405. The days Stats counted
 *  whole came out the same. Records use these days here and Stats' own rows after them. Totals only. */
export const RECOUNTED_DAYS: readonly (readonly [date: string, distinct: number, miles: number])[] = [
  ['2026-11-27', 1_757, 212_446],
  ['2026-11-28', 1_239, 160_735],
  ['2026-11-29', 963, 123_579],
  ['2026-11-30', 2_255, 260_405],
  ['2026-12-01', 2_256, 255_910],
  ['2026-12-02', 2_271, 257_482],
  ['2026-12-03', 2_266, 252_508],
  ['2026-12-04', 2_238, 253_137],
  ['2026-12-05', 1_251, 147_435],
  ['2026-12-06', 1_004, 125_538],
  ['2026-12-07', 2_245, 257_298],
  ['2026-12-08', 2_279, 259_221],
  ['2026-12-09', 2_272, 256_863],
  ['2026-12-10', 2_281, 258_757],
  ['2026-12-11', 2_230, 253_474],
  ['2026-12-12', 1_306, 149_549],
  ['2026-12-13', 1_000, 124_262],
  ['2026-12-14', 2_256, 259_133],
  ['2026-12-15', 2_262, 256_782],
  ['2026-12-16', 2_273, 257_455],
  ['2026-12-17', 2_271, 252_626],
  ['2026-12-18', 2_211, 250_679],
  ['2026-12-19', 1_257, 155_585],
  ['2026-12-20', 978, 122_432],
  ['2026-12-21', 2_229, 258_437],
  ['2026-12-22', 2_252, 257_459],
  ['2026-12-23', 2_247, 254_021],
  ['2026-12-24', 2_104, 247_739],
  ['2026-12-25', 943, 124_452],
  ['2026-12-26', 1_215, 157_436],
];
