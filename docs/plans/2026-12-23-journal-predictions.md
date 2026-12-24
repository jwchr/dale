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
   (estimate from trip and stop counts; the same estimate predicted the 21 of 113 that fit today, exactly). The
   seconds are a signed whole number (a predicted time just before `observedAt` is negative). The choice is made
   per trip change, not per batch: a trip change with any prediction that is not a whole second from `observedAt`,
   whose own `observedAt` differs, or whose kind is neither arrival nor departure keeps the old `predictions` form
   for that trip only, so nothing is rounded or lost and one odd prediction cannot push the whole batch over the
   limit. A trip change never carries both fields.
2. Full order when a batch is still too large (today it is ghost conflicts, unmatched positions, predictions,
   records): (1) ghost conflicts, (2) predictions (reason `predictions-payload-limit`, as today), (3) unmatched
   positions, (4) records (`payload-limit`). Only steps 2 and 3 swap.
3. Readers: `earlierBuses.fold` reads `predictionRows` and the old `predictions` (old batches stay readable for
   good). No other code reads trip changes from a batch (checked by search for `tripChanges`); Transit Trouble and
   Earlier buses also read the omission reason, which keeps its meaning.
4. The batch version number stays the same: the new field is optional, and every other reader ignores it.
5. Room in the Worker's own storage. Each batch also waits 6 hours in the Worker's journal (`HISTORY_HOT_MS`), which
   may hold 250,000,000 bytes (`MAX_JOURNAL_BYTES`); past that a save is refused (`storage-limit`). Predictions are
   optional and the raw originals keep them all, so they must never cause that: when the journal is above 80% of
   its limit, a batch is written without predictions (reason `predictions-payload-limit`), exactly as an oversize
   batch is today.

## What does not change
- The raw originals under `raw/v1/` already keep every prediction NJ Transit sent. Nothing there changes.
- No extra requests to NJ Transit, no new R2 objects (same one batch and one manifest per save), no public field.
- No limit is raised. There is no daily byte budget; the limits are the daily write budget (1,000,000, counted
  per object, so unchanged by larger batches), the journal's 250,000,000 bytes (item 5) and the archive's
  500,000,000,000 bytes in total (72.4 GB used on Dec 23, 2026, `/v1/collection`).

## Cost
About 3.4 compressed bytes per prediction (measured). At several thousand predictions per daytime save that is very
roughly 30 to 60 MB more a day (estimate), beside 29.4 MB of batches and 2.83 GB of raw originals a day now: about
2% faster archive growth. The code change reports the real figure from its first day.

Journal room (item 5): on Dec 23, 2026 at 10:05 PM the journal held 698 batches in 105.8 MB (`/v1/collection`),
about 152,000 bytes each, nearly all without predictions. Rows add about 11.6 bytes a prediction, an estimated
46,000 to 87,000 bytes a batch, so about 140 to 170 MB for the same 6 hours (estimate); if every batch were as
large as the largest estimated one (320,000 bytes) it would be about 225 MB. Both are under the 250 MB limit, the
second only barely, which is why item 5 exists. A day busier than Dec 18 (more trips in service, a storm) makes
batches larger; then item 5 or the 512,000-byte limit drops predictions for those saves and nothing else.

## Tests (each rule shown to fail on a planted wrong result; synthetic data only)
- A batch that today would drop predictions keeps them as rows, and the fold gives the same result from rows as from
  the old form.
- A sub-second, mismatched or unknown-kind prediction keeps the old form for its own trip change only; the other
  trip changes in the same batch still use rows. A prediction earlier than `observedAt` round-trips as a negative row.
- Too large even with rows: ghost conflicts go first, then predictions, and unmatched positions stay; still too
  large: positions go, then records.
- Journal above 80% of its limit: the batch is saved without predictions and with everything else; at 80% or
  below it keeps them.
- An old batch with `predictions` still folds.

## Risk and rollout
History collection is risky: this plan and the code each get two outside reviews, and the Worker deploy waits for
the owner's yes. Undo is the previous Worker version. That version cannot read `predictionRows`: for batches
written in between, it finds no predictions (what it finds in most daytime batches today), so Earlier buses shows
no NJ Transit prediction for buses in that window and nothing wrong is shown. The rows stay in the archive and are
read again once a Worker with the new reader is live; the raw originals are untouched either way.
