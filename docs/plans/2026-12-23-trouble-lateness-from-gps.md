# Transit Trouble: measure lateness from GPS stop passes (#260)

December 23, 2026. Plan only, based on main `29e5baf`. Nothing here is built or deployed.

## The problem, measured

The nightly Transit Trouble report has never measured a single bus as late or on time since its current method began on December 7. The public summary read on December 23 shows 12 days, 2,847 bus-days seen, `measuredBusDays: 0`, `stopSamples: 0`, `late5BusDays: null`, `worstDelayMs: null`, and every day `partial`. On the Stats page that leaves "Your lines yesterday", the rush-hour split and the worst-delay record empty.

Cause: the reducer counts lateness only from a saved `stopCall` with status `stopped_at` (`worker/transit-trouble-reducer.ts`, the `batch.records` loop). A `stopCall` is made only when NJ Transit's bus position feed sends `currentStatus` with a stop ID or stop sequence (`worker/normalize.ts`, the `stopCall` line). It never does. Checked in the private archive, 13 raw `getVehiclePositions` files a day sampled across December 1, 5, 18 and 23: 42,006 vehicle rows, `currentStatus` absent on every one, no stop ID, no stop sequence. A 41-batch sample of December 18's saved batches held 7,667 GPS records and no `stopCall`.

A second, smaller cause keeps every day `partial`: 33 of those 41 batches carry `omissionReason: 'predictions-payload-limit'` (NJ Transit's predictions trimmed to fit the 512,000-byte batch cap since statewide saving, D84), and the reducer counts each as a coverage gap although it never reads predictions.

## What already exists

"How sure are we?" (arrival confidence) had the same gap and solved it in #383: `gpsPasses` in `src/domain/gpsArrivals.ts` estimates when a bus passed each stop from its GPS fixes along the trip's own stop line, with noise, speed and bracketing guards, and `deriveArrivals` in `src/domain/arrivalConfidence.ts` prefers an official stop call and fills the rest from GPS. It was reviewed by Codex and CodeRabbit and has produced 2,332,423 arrivals on the live Worker (`/v1/collection`, December 23).

## The change

1. **Lateness from GPS passes.** In `foldPoll`, after the census match, feed each matched corridor record's fix (trip instance, bus, NJ Transit time, lat, lon) through `gpsPasses` for that trip's stop line, keeping the carry per trip instance and stop-list fingerprint in `TroubleWork` (bounded like `GpsContinuity`: 30 minutes, 2,000 trips). Each pass becomes a stop sample exactly where a `stopped_at` call is used today: same first-sample-per-trip-and-stop rule, same conflict handling, same `priorHealthy` requirement before a delay is trusted, same skip of schedule-estimated stops. An official stop call, if NJ Transit ever sends one, still wins for that stop.
2. **A pass with only a "not before" bound** (`GpsPass.notBefore`) is not a measured arrival: it counts as a stop sample with `delay: null`, never as late or on time.
3. **Prediction-only omissions stop counting as gaps.** `predictionOmissions` stays as its own count in coverage; it no longer adds to `gaps`, because nothing in the report reads predictions. Batches that lost GPS records (`payload-limit`) remain gaps.
4. **`METHOD_VERSION` 3.** Running totals restart (they hold nothing measured). The job starts at the newest finished day so the page is current the next morning; older days are not recomputed in this change.
5. **Wording.** The Stats page source line for these numbers says the times are Dale's estimate from NJ Transit's GPS, about 30 seconds apart (English and Spanish). No new screen, section or control.

## What can go wrong, and the tests

All unit tests use synthetic fixtures; no archive data enters the repository.

| Risk | Test |
| --- | --- |
| A bus sitting at the first stop before departure reads as early | A fixture bus waits 10 minutes at its first stop, then leaves on time: assert the first stop is not counted late or early by more than one poll interval; decide from what `gpsPasses` returns there, and leave the first stop out of lateness if it cannot tell departure from waiting |
| One bad fix far down the line marks every stop passed | Reuse the #383 glitch fixtures through `foldPoll`; assert no samples from a refused fix |
| A gap in polls makes a pass time a guess | A pass bracketed across a gap longer than `MAX_POLL_GAP` gives `delay: null` (the existing `priorHealthy` rule) |
| Two buses claim one trip | Existing conflict tests still pass with GPS samples |
| Stop list changes at the weekly schedule rollover | Carry is keyed by stop-list fingerprint; a changed list starts clean |
| Old stored days or summaries fail the strict validators | Method 2 rows are ignored by method, as method 1 rows are today; `scanStored` covers method 3 rows |
| More work per step slows the catch-up | Measure fold time on a 2,811-poll synthetic day before and after; `gpsPasses` runs only for corridor trips with a new fix |
| A wrong result that looks right | Plant: shift the fixture schedule by 6 minutes and confirm late5 changes; revert |

After deploy (needs the owner's yes): the next morning's summary must show `measuredBuses > 0` and `stopSamples > 0`, and three buses picked from the Stats page are checked by hand against their saved fixes and the schedule.

## Not in this change

Bad-weather comparison, miles on the corridor and train stats (the rest of #260) stay unbuilt. Each needs this lateness base first; they follow as separate plans.

## Checked before building

- `gpsPasses` / `deriveArrivals` (this repository, #383): reused, not rewritten.
- GTFS-Realtime `VehiclePosition.current_status`: optional in the specification; NJ Transit does not send it (measured above).
- NJ Transit `getTripUpdates` predictions: not used as "actual" arrival, because a prediction is not an observation.
- No new dependency, no new NJ Transit request, no new storage: the carry lives in the existing job row.
