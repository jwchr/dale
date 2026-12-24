# Plan: keep NJ Transit's predictions in every saved batch

Why now: Jeff, Dec 23, 2026, asked for a review of "the way we're storing this tremendous amount of data and then
recovering it for analysis". This is finding D of that review. It follows D92 (#250, Earlier buses).

## What this does for the rider
Earlier buses (#250) compares what NJ Transit predicted with what a bus did. Today most saves throw the predictions
away, so that comparison has little to work with during the day. After this change every save keeps them.

## Depends on
PR #525 (Earlier buses keeps a full weekday) must be live first. Earlier buses keeps its own saved copy, and before
#525 that copy had a 1.8 MB limit that a full weekday of GPS estimates alone already passes (about 3.45 MB, measured
from the Dec 23 schedule: 3,301 corridor trips, 158,918 stop calls), so it froze every morning. With predictions
kept, it would freeze sooner. #525 saves it in parts up to 9 MB and drops a stop's predictions once GPS shows the bus
passed it; a full weekday with every prediction still ahead is then about 4.2 MB (same measurement), and if a page is
still too big its predictions go first.

## How it was measured
A private read-only copy of the archive reader (`wrangler dev`, never deployed, GET only, `v1/` keys only) listed the
Dec 18, 2026 partition and opened every 25th batch (113 of 2,811). For each, a script counted trips, predictions and
bytes as saved, and the same predictions written as rows. Measured: bytes per prediction in both forms, how many
batches carried the omission reason, whether every `observedAt` matched and every time was a whole second. Estimated:
the size of a batch that dropped its predictions (from its trip and stop counts and the measured bytes per
prediction; the same estimate gave exactly the 21 of 113 batches that fit), daily growth and journal use. The
scripts and data stay outside the repo (raw feed data is never committed).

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
   positions, (4) records (`payload-limit`). Only steps 2 and 3 swap. Ghost conflict markers dropped in step 1 are
   tried again after each later step (2, 3 and 4) and kept whenever they fit, as today's code does after each of
   its steps, so replay never loses a marker that had room.
3. Readers: `earlierBuses.fold` reads `predictionRows` and the old `predictions` (old batches stay readable for
   good). A row that is not an array of three safe whole numbers with kind 0 or 1 is skipped, never guessed; the
   rest of that trip change still folds. Offsets count from `observedAt` in epoch milliseconds, so clock changes do
   not affect them. No other code reads trip changes from a batch (checked by search for `tripChanges`); Transit Trouble and
   Earlier buses also read the omission reason, which keeps its meaning.
4. The batch version number stays the same: the new field is optional, and every other reader ignores it.
5. Room in the Worker's own storage. Each batch also waits in the Worker's journal: 6 hours (`HISTORY_HOT_MS`) when
   the archive is working, and until it is copied to the archive when it is not. Today the journal may hold 250,000,000
   bytes (`MAX_JOURNAL_BYTES`); past that a save is refused (`storage-limit`) and that batch is lost. Predictions are
   optional and the raw originals keep them all, so they must never shorten how long an archive outage can last
   before a batch is lost. Three rules:
   - A batch keeps predictions only while the archive is keeping up: the oldest batch not yet copied to the archive
     (`oldestUnarchivedAt()`) is under 15 minutes old. `null` means nothing is waiting, which counts as keeping up.
     In an outage, new batches are small again within 15 minutes.
   - The journal limit rises from 250,000,000 to 400,000,000 bytes, inside the Worker database's 2 GB (D106; the
     database held 217.7 MB on Dec 23, 2026, journal included).
   - Backstop: above 80% of the limit a batch is written without predictions.
   - A batch left without predictions by either rule is written with the existing reason `predictions-payload-limit`,
     which every reader already treats as "predictions left out, everything else kept"; no new reason is added.
   Outage room, estimated from the journal on Dec 23 (152,000 bytes a batch, about two batches a minute):
   today about 8 hours before the first lost batch; with predictions and only the 80% backstop about 4.5 to 5
   hours; with these three rules about 14 hours.

## What does not change
- The raw originals under `raw/v1/` already keep every prediction NJ Transit sent. Nothing there changes.
- No extra requests to NJ Transit, no new R2 objects (same one batch and one manifest per save), no public field.
- One limit is raised: the journal's, from 250,000,000 to 400,000,000 bytes (item 5). There is no daily byte
  budget; the other limits stay as they are: the daily write budget (1,000,000, counted per object, so unchanged by
  larger batches) and the archive's 500,000,000,000 bytes in total (72.4 GB used on Dec 23, 2026, `/v1/collection`).

## Cost
About 3.4 compressed bytes per prediction (measured). At several thousand predictions per daytime save that is very
roughly 30 to 60 MB more a day (estimate), beside 29.4 MB of batches and 2.83 GB of raw originals a day now: about
1 to 2% faster archive growth. Batches and raw originals share one byte ledger (500 GB in all, raw saving stops at
498 GB), so this brings the day raw saving stops forward by about the same 1 to 2%: a few days, around May 2027 at
today's rate (72.4 GB used on Dec 23, 2026). The code change reports the real figure from its first day.

Journal room (item 5): on Dec 23, 2026 at 10:05 PM the journal held 698 batches in 105.8 MB over 6 hours (`/v1/collection`),
about 152,000 bytes each, nearly all without predictions. Rows add about 11.6 bytes a prediction, an estimated
46,000 to 87,000 bytes a batch, so about 140 to 170 MB for the same 6 hours (estimate); if every batch were as
large as the largest estimated one (320,000 bytes) it would be about 225 MB. Both are under today's 250 MB limit,
the second only barely, which is why item 5 raises it to 400 MB and stops predictions above 80% (320 MB). A day busier than Dec 18 (more trips in service, a storm) makes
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
- Every drop of predictions (size, lag or backstop) clears both `predictionRows` and any old-form `predictions`
  kept for a single trip change, and writes `predictions-payload-limit`.
- Archive behind by 15 minutes or more: the batch is saved without predictions; under 15 minutes it keeps them.
- Ghost conflict markers come back when the batch fits once predictions are dropped.
- A malformed row (wrong length, not whole numbers, kind 2) is skipped and the rest of the trip change folds.
- An old batch with `predictions` still folds.

## Risk and rollout
History collection is risky: this plan and the code each get two outside reviews, and the Worker deploy waits for
the owner's yes. Undo: first ship a Worker with the new reader and the 400 MB journal limit, and the writer turned
off; a second deploy turns the writer on. Rolling back the writer then never needs an older reader, and never drops
the journal limit below a backlog that built up during an outage. If the previous Worker version is restored anyway, it cannot read
`predictionRows` and its Earlier buses checkpoint moves past those batches without their predictions. A trip
then keeps the last prediction the old reader saw before the new writer started (a cancellation or skipped stop
in those batches still clears it), so where a bus has no GPS evidence Earlier buses can show that older
prediction, labeled with its own older source time, never as newer. Trip evidence also carries past midnight for
overnight service, so those older predictions can last into the next morning until the trips are pruned.
The restored version writes the old `predictions` form again, so this affects only batches written between the
writer deploy and the rollback. Recovery needs no data change: the retained predictions age out as their trips are
pruned; the skipped rows are behind the checkpoint, so no reader goes back to them. The batches keep the rows, and
the raw originals are untouched.
