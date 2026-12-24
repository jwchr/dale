# Plan: keep NJ Transit's predictions in every saved batch

Why now: Jeff, Dec 23, 2026, asked for a review of "the way we're storing this tremendous amount of data and then
recovering it for analysis". This is finding D of that review. It follows D92 (#250, Earlier buses).

## What this does for the rider
Earlier buses (#250) compares what NJ Transit predicted with what a bus did. Today most saves throw the predictions
away, so that comparison has little to work with during the day. After this change every save keeps them.

## What is wrong (measured on the saved day Dec 18, 2026, 113 of its 2,811 batches, every 25th)
- A batch may be at most 512,000 bytes (`MAX_BATCH_BYTES`, `worker/history-journal.ts`). When it is larger, the journal
  drops every prediction in it (`omissionReason: 'predictions-payload-limit'`). That happened in 92 of the 113 sampled
  batches; only the 21 overnight ones kept predictions.
- The cause is how a prediction is written: `{stopIndex, at, observedAt, kind}` takes 80.9 bytes on average (45,276
  predictions measured). A daytime save carries up to 99 trips, an estimated 890,000 bytes at the largest.
- In all 45,276, `observedAt` equaled its trip update's `observedAt` (the only reader, `src/domain/earlierBuses.ts`,
  already refuses any that differ), and every time was a whole second.
- The size order is also wrong in one place: when a batch is too big, the journal first strips the positions of
  buses with no matching trip from the census, and only then drops predictions. The stripped positions are not put
  back, even when the batch would have fit without predictions. None of the sampled batches held such positions, so no
  loss was seen, but optional predictions should never cost census evidence.

## Change
1. New trip-change field `predictionRows`, replacing `predictions` in new batches: one row per prediction,
   `[stopIndex, seconds from the trip update's observedAt to the predicted time, 0 for arrival or 1 for departure]`.
   Measured on the same 45,276 predictions: 11.6 bytes each. The largest sampled batch would be about 320,000 bytes
   (estimate from trip and stop counts; the same estimate predicted the 21 of 113 that fit today, exactly). A
   prediction that is not a whole second from `observedAt`, or whose own `observedAt` differs, keeps the batch on the
   old `predictions` form, so nothing is rounded or lost.
2. Order when a batch is still too large: drop predictions first (reason `predictions-payload-limit`, as today),
   and strip unmatched positions only if it is still too large after that.
3. Readers: `earlierBuses.fold` reads `predictionRows` and the old `predictions` (old batches stay readable for
   good). No other code reads trip changes from a batch (checked by search for `tripChanges`); Transit Trouble and
   Earlier buses also read the omission reason, which keeps its meaning.
4. The batch version number stays the same: the new field is optional, and every other reader ignores it.

## What does not change
- The raw originals under `raw/v1/` already keep every prediction NJ Transit sent. Nothing there changes.
- No extra requests to NJ Transit, no new R2 objects (same one batch and one manifest per save), no public field.
- The existing daily byte and write budgets of the archive still apply and are not raised.

## Cost
About 3.4 compressed bytes per prediction (measured). At several thousand predictions per daytime save that is very
roughly 30 to 60 MB more a day (estimate), beside 29.4 MB of batches and 2.83 GB of raw originals a day now: about
2% faster archive growth. The code change reports the real figure from its first day.

## Tests (each rule shown to fail on a planted wrong result; synthetic data only)
- A batch that today would drop predictions keeps them as rows, and the fold gives the same result from rows as from
  the old form.
- A sub-second or mismatched prediction keeps the old form.
- Too large even with rows: predictions go, unmatched positions stay; still too large: positions go.
- An old batch with `predictions` still folds.

## Risk and rollout
History collection is risky: this plan and the code each get two outside reviews, and the Worker deploy waits for
the owner's yes. Undo is the previous Worker version; batches written meanwhile stay readable by both.
