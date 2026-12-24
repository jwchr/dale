# Transit Trouble: measure lateness from GPS stop passes (#260)

December 23, 2026. Plan only, based on main `29e5baf`. Nothing here is built or deployed.

## The problem, measured

The nightly Transit Trouble report has never measured a single bus as late or on time since its current method began on December 7. The public summary read on December 23 shows 12 days, 2,847 bus-days seen, `measuredBusDays: 0`, `stopSamples: 0`, `late5BusDays: null`, `worstDelayMs: null`, and every day `partial`. On the Stats page that leaves "Your lines yesterday", the rush-hour split and the worst-delay record empty.

Cause: the reducer counts lateness only from a saved `stopCall` with status `stopped_at` (`worker/transit-trouble-reducer.ts`, the `batch.records` loop). A `stopCall` is made only when NJ Transit's bus position feed sends `currentStatus` with a stop ID or stop sequence (`worker/normalize.ts`, the `stopCall` line). It never does. Checked in the private archive, 13 raw `getVehiclePositions` files a day sampled across December 1, 5, 18 and 23: 42,006 vehicle rows, `currentStatus` absent on every one, no stop ID, no stop sequence. A 41-batch sample of December 18's saved batches held 7,667 GPS records and no `stopCall`.

A second, smaller cause keeps every day `partial`: 33 of those 41 batches carry `omissionReason: 'predictions-payload-limit'` (NJ Transit's predictions trimmed to fit the 512,000-byte batch cap since statewide saving, D84), and the reducer counts each as a coverage gap although it never reads predictions.

## What already exists

"How sure are we?" (arrival confidence) had the same gap and solved it in #383: `gpsPasses` in `src/domain/gpsArrivals.ts` estimates when a bus passed each stop from its GPS fixes along the trip's own stop line, with noise, speed and bracketing guards, and `deriveArrivals` in `src/domain/arrivalConfidence.ts` prefers an official stop call and fills the rest from GPS. It was reviewed by Codex and CodeRabbit and has produced 2,332,423 arrivals on the live Worker (`/v1/collection`, December 23).

## The change

1. **Lateness from GPS passes.** In `foldPoll`, after the census match, feed each matched corridor record's fix (the record's `observedAt`, lat, lon; the census join still uses `sourceAt`) through `gpsPasses` for that trip's stop line. `gpsPasses` itself is not changed. The carry lives in `TroubleWork`, keyed by trip instance, bus and stop-list fingerprint, so one bus's position is never joined to another bus's (bounded like `GpsContinuity`: 30 minutes, 2,000 entries, pruned by the poll clock). Each pass becomes a stop sample through the same function a `stopped_at` call uses: same conflict handling, same skip of schedule-estimated stops. A stop sample records whether it came from GPS, so an official stop call, if NJ Transit ever sends one, replaces a GPS sample for the same bus and stop and is never replaced by one.
2. **When a GPS pass counts as measured.** `GpsPass.notBefore` is the earlier fix a pass lies after; `gpsPasses` sets it on every between-fixes pass and on an at-stop pass that has a recent earlier fix, and leaves it out at a cold start or after a gap. A pass gives a delay only when all three hold: `priorHealthy` on this poll, `notBefore` is set, and the fix is at most `MAX_POLL_GAP` (45 seconds) after `notBefore`. The estimate is then wrong by at most that bracket. Every other pass (no earlier fix, or a bracket longer than 45 seconds, up to the 3 minutes `gpsPasses` allows) is a stop sample with `delay: null`, never late or on time. The bound comes from the two fixes themselves, not from the polls between them, so a bracket of 45 seconds or less holds whatever happened to the polls inside it. One more guard: `gpsPasses` can replace its position without marking a stop reached (two agreeing refused fixes, or a backward or too-fast fix after a gap over 3 minutes), and the next at-stop pass would then carry a `notBefore` that is not a real arrival bound. `gpsPasses` stays unchanged; the reducer keeps a `clean` flag beside each carry (the earlier fix was accepted normally, with no pending refusal and no reset) and a pass is measured only when that flag was set before the fix that produced it.
2a. **No double counting.** A GPS-only record with no census match is skipped without adding to `exclusions`: its bus was already counted there by the census or conflict step.
3. **Prediction-only omissions stop counting as gaps.** `predictionOmissions` stays as its own count in coverage; it no longer adds to `gaps`, because nothing in the report reads predictions. Batches that lost GPS records (`payload-limit`) remain gaps.
4. **`METHOD_VERSION` stays 2.** Every stored row is keyed by method: the control row (with `ghostPending` and `ghostSkippedDays`), the `ghost-runs` checkpoint, the day rows and the summary's bus-day and missing-day totals. A bump would silently drop the private ghost state and the public bus counts (CodeRabbit on this plan). Earlier days hold zero measured lateness, so nothing is mixed. The job keeps going in date order from its saved pending day and skips no day. A day that was half folded by the old code (its saved `work` has no GPS carry) is folded again from its first poll, so no day is half measured. The Stats page fills "yesterday" once the job has caught up; the catch-up rate is measured after deploy and reported.
5. **Wording.** The Stats page source line for these numbers says the times are Dale's estimate from NJ Transit's GPS, about 30 seconds apart (English and Spanish). No new screen, section or control.

## What can go wrong, and the tests

All unit tests use synthetic fixtures; no archive data enters the repository.

| Risk | Test |
| --- | --- |
| A bus sitting at the first stop before departure reads as early | `gpsPasses` never emits stop 0. A fixture bus waits 10 minutes at its first stop, then leaves: assert no sample for stop 0 |
| A bus comes out of the tunnel already at the last stop | Last stop with a fix within 45 seconds before: measured. Last stop after a blackout (no `notBefore`, or a bracket over 45 seconds): `delay: null`. Trip ends with no at-stop fix: no last-stop sample |
| One bad fix far down the line marks every stop passed | Reuse the #383 glitch fixtures through `foldPoll`; assert no samples from a refused fix |
| A gap makes a pass time a guess | (a) poll 1 at stop 3, poll 2 missing, poll 3 healthy without the bus, poll 4 healthy at stop 6: `delay: null`. (b) all polls healthy but the bus's GPS stalls 2 minutes 50 seconds, then appears 3 stops on: `delay: null` |
| Two buses claim one trip across polls | Bus A at stop 2 on poll 1, bus B at stop 5 on poll 2, same trip: no samples for stops 3 and 4; when both reach one stop, `conflict` and both buses uncertain. Existing same-poll conflict tests still pass |
| An official stop call loses to an earlier GPS guess | Earlier interpolated GPS pass, then a later official stop call for the same bus and stop: the official one is kept |
| One rejected bus counts twice | A stale corridor bus with a GPS record in the same poll: `exclusions` is 1 |
| Prediction trimming marks days partial | `predictions-payload-limit` adds to `predictionOmissions`, not `gaps`; `payload-limit` still adds to `gaps` |
| A restart or replay changes the answer | Save `TroubleWork` mid-day, resume, replay a poll: same report and carry; carries older than 30 minutes are pruned by the poll clock |
| Midnight | Two fixes around `day.end` bracketing a stop: a pass before `day.end` is kept, one at or after it is not |
| Stop list changes at the weekly schedule rollover | Carry is keyed by stop-list fingerprint; a changed list starts clean |
| The upgrade loses stored state or half-measures a day | A stored old-style mid-day checkpoint with a pending ghost rollup, then run to completion: the day's report equals a clean full-day run and the rollup completes; `scanStored` accepts a `work` with the GPS carry |
| A reset position passes as an arrival bound | A bus sits at a stop while two fixes are refused and then agree, next fix at the same stop: `delay: null`; same after a backward fix following a gap over 3 minutes |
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
