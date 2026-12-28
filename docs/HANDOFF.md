# Handoff: current state

Updated 2026-12-27. Repository `jwchr/dale`; public app https://jwchr.github.io/dale/, also opened by the short address dale.jeffchristman.com, a Cloudflare forward (D128; never set it as a GitHub Pages custom domain: that moved every page of the site and broke Dale for about 3.5 hours on Dec 27). Rules: `CLAUDE.md`. Decisions: `docs/DECISIONS.md`. Order of work: `docs/plans/2026-12-18-review-roadmap.md`. This is a short status page, no diary: what each pull request did is in `git log` and on GitHub, and the long version of this file ended at commit 86bdcd65.

## Built and live
- **Site:** CI publishes main after every merge that changes the app; docs-only merges do not build. The version stamp is top right.
- **Worker:** last deployed Dec 27 from e3965778 (#642). Pins for the next deploy: `expected_worker_version=7c36b96e-17c1-4ccb-82c0-90bed68caff0` (read again with `qualify-enabled` first, since setting or clearing the replay lease can change it; a normal deploy refuses while a lease is set), `canonical_context_key=46de297361cf:d89c424ca619057b145df59101e92a8caaa0f171bef8db842326c0f6c26f5dfa` (service through 2027-01-22). It cannot go back to 971b578d or older (the 1 TB archive limit).
- **Look:** one blue Household look with the helix photo, English only (Spanish strings kept but off, D109), tilted street map (D110), two columns from about 1,000 px wide (E11).
- **Dashboard:** saved trips in the rider's order, next buses with NJ Transit's prediction and GPS or the schedule, on-time colors, usual range, fare zones, a late bus at the terminal counts to the board's time (D96), posted notices and detours for the first saved trip's lines, "Just left", last bus tonight, connection map. In New York (only when location is already allowed) the direction buttons give way to the buses home (D97).
- **Bus check and Bus Lock:** exact-bus lock, road distance, speeds (also under the chase map, D98), the terminal board's gate and countdown until a bus's GPS starts (D96), Dale's own estimate beside NJ Transit's, "How sure are we?", stop alerts while Dale is open, last bus home. When the bus is late or loses its signal, one button opens one screen with other buses, the Penn Station guide, Uber and Lyft.
- **Follow a bus and chase by car (E8):** the followed bus on a map with its next stops; Catch it by car shows which stops ahead the rider can reach first. The drive is worked out on the phone and the phone's place never leaves it (#590, #597). A driving screen shows the minutes to spare as one big number and says changes out loud (#604); its voice and keep-awake are not yet tried on a real phone.
- **Get me home and Get me to New York:** near-home stops with real walking and driving distances (D93, D119); Get me to New York works drives out on the phone, at once, for every stop within 3 miles, and asks the server for walks. Trains are among the choices (#603), with NJ Transit's live times on the cards when it reports them (`/v1/trains`, #609, #614, D125). A train NJ Transit cancelled, or one that skips the rider's station, is one short line in the list, and the next trains take its place (D126). PATH is one folded line under the cards, since Penn was never slower in the timetable. Get me home also has Get me close and To my doorstep (D88, #610): scheduled bus times and car rides worked out on the phone. Phone Back goes back one screen at a time (#599; not yet tried on Jeff's phone).
- **Car tab (D129):** beside Bus and Train. Port Authority's minutes, usual minutes and speed for both levels of the GW Bridge and the tunnels, 511NJ reports on I-80, I-95, the Henry Hudson, the FDR and Route 495, Google Maps for the whole drive, and an hour-by-hour forecast for today and six days from the past weeks, odd days and holiday weekends left out (`/v1/crossing-forecast`, D130). Weekend ranges appear once three ordinary Saturdays or Sundays are saved, about Jan 9 and 10.
- **Live map (D115 to D118):** every reporting NJ Transit bus, light rail car and train, one followed at a time.
- **PABT gates, Schedules, Find a stop, Train board, Stats, Data usage, Storm center (E16).**
- **History:** private statewide raw archive in R2 (D84), nightly ghost-bus, bus lateness and train lateness counts (#613, #617; trains show on Stats once a day is counted, #616; every saved day since Nov 25 is counted, newest first, and Stats' records use the days recounted from the raw archive), arrival history. Raw answers can be read from 15-minute packs; weather answers are written that way since Dec 26 (#594, #607). A pack that cannot be built goes behind the newer ones and is kept until it can be.
- **Scoring tool (G3, #600):** scores NJ Transit's own estimates against saved GPS, offline on the owner's Mac.
- **On Jeff's Mac, not in this repository:** `com.jeff.dale.traffic-recorder` saves free public feeds, about 0.8 GB a day; its drive has room until about mid-April 2027. The DOE ODIN outage feed has been down at its source since Dec 11. Nothing recorded is deleted.
- **Built, not turned on:** same-hour history (`VITE_HOUR_POOL`); stop alerts with the phone locked (`docs/LOCKED_STOP_ALERTS.md`); unusual-days groups (#419); town borders for Welcome cards (#208).

## Waiting on the owner
- Same-hour "How sure are we?" (one site setting).
- Locked-phone stop alerts: two Cloudflare secrets, set right after a weekly rollover, then a real ride.
- Email to NJ Transit for fare zone data (D74; draft ready).
- Rider toggle (E12): what each side shows. Public or household only.
- A read-only archive token for G1.
- A phone test on both household phones (Android Chrome, iPhone Safari).
- Any new live rail access check needs his yes (`docs/RAIL_API_CHECK.md`). Rider-shared GPS (#105) needs a privacy review and its own OK.

## Next
0. The open rows of the roadmap, in its order (D108). E1 steps 4 and 5 (nightly score, one line on screen) follow the January scoring rerun. Packs for the other feeds follow two full days of weather packs and a restore drill (B9, G4).
1. Bus history kept by day (`docs/ARRIVAL_CONFIDENCE.md`): the replay of older days finished Dec 27 (354,014 missed arrivals put back, none failed). The answers come from it once the Worker is deployed with `ANSWER_FROM_DAYS` on; clear the check lease (`backfill-clear`) first. A later PR stops writing the old table, which stays until Jeff says it may go.
2. Weekly rollover about Dec 31: `qualify-enabled` for fresh pins, then `rollover-enabled`, which needs Jeff's OK (`docs/HISTORY_COLLECTION.md`, D68). Then rerun `npm run check:real`.
3. After Dec 31 remove the `20261231 355` entry in `KNOWN_DAY_TYPES` and the used holiday tables. Compare live buses with the table on Jan 1. Recheck weekend history Jan 4. Add the MLK Day table from Jan 11.
4. Parked, not to be raised again until the owner does: TRANSCOM Data Exchange, the likely source of live road speeds (his answer Dec 23: "not now", D118; account approved Dec 17). New York City's own speed feed stopped Dec 18.
5. Later: more lines (D99), unusual days (`docs/plans/2026-12-04-unusual-days.md`), simpler travel screens (#113), stop photos (#106), tour content (#99), CR2 and CR4 of #431.

## Known problems
- **Arrivals missed:** buses report under their next trip before it starts, and Dale counted those places as arrivals, so about 1 in 6 real arrivals were lost and Earlier buses listed buses that had not left. Fixed in #611, live since Dec 26 at 11:34 AM ET; wrong Earlier buses entries from before then clear within about a day. Raw positions are saved, and the replay of Dec 27 put the missed ones back (Next, item 1).
- **Recount of buses with no GPS:** done Dec 27 for Dec 8 to 24, no day given up. One older day a day is now counted again in the background with the newer method.
- **Not yet seen since its fix:** a weekday morning rush with live times for every bus (#566; Monday, Dec 28); a full day at about 2,880 polls a feed (#591); a midnight GPS drop filled from the second feed (#546); a full weekday of Earlier buses (#525); a restart by the backup timer (#540).
- **`npm run check:real`** (12:25 AM, 8:07 AM and 5:37 PM ET on GitHub) lists old days still being recounted as "Catching up" without failing; a day added since yesterday, a day given up, a recount that stopped, or any limit hit in the last 24 hours fails it. GitHub starts it 2 to 4 hours late. It checks lines against holiday tables, day types, history, hidden buses, space and daily limits. A scheduled task in Jeff's Claude app emails him when something critical is wrong.
- **Room:** the archive grows about 2.6 GB a day and stops itself at 998 GB, around December 2027; arrival history has 900 MB, until about the end of July 2027 (the history by day is the lasting fix); the history database allows 1,000,000 writes a UTC day.
- **Tidy history copies at rush hour** still hold only the buses nearest the corridor when an answer is too large; the raw originals hold every bus and every prediction (follow-up to #566).
- **Holidays:** NJ Transit's file leaves the Oradell garage on weekday buses on Christmas and drops the 355 on New Year's Day. The app corrects both (`src/domain/holidayCorrections.ts`); the Worker reads the file as it is, so corrected buses show scheduled times only. Delete each correction after its day but keep `WRONG_TRIP_NAMES`, which a rebuilt day needs.
- **New Year's Eve:** the 355's "How sure are we?" card finds little history. Accepted.
- **"Not enough trips yet" on weekends** for lines counted only since early December; clears by about Jan 3.
- **Train timetable:** refreshes itself: every publish takes NJ Transit's newest file, and `train-timetable.yml` looks four times a day and publishes when it changed. A broken file is refused and riders keep the last good one (red run). GitHub stops timed checks after 60 days without a commit; publishes still take the newest file. Walks to stations (`walks.json`) are still measured by hand; the real-data check fails if a station is renamed.
- **Raw history:** 110 polls were lost before Dec 12, none since. To turn off the outage backup set `RAW_OVERFLOW` to `off`; never delete the line.
- **Cancellation age:** a schedule row drops a cancellation after 2 minutes without a fresh report, while a locked ride keeps it. Unverified against saved history; check before changing.
- **Clock change:** check how NJ Transit writes 00:00 to 02:59 before March 14, 2027.
- **Gate card:** shows construction advisory 2176177; remove it when the advisory ends.
- **Phones:** MyBus on iPhone cannot prefill the text. A second open tab can keep the old home photo until refreshed (#168). A real iPhone check is still open.
- **Flaky under load, pass alone:** `map-errors.spec.ts`, `live-bus.spec.ts:268`, `locked-alerts.spec.ts:299` and `:399`, `header-wrap`. Run one `npm run verify` at a time.
- NJ Transit feed quirks: `docs/HISTORY_COLLECTION.md` ("Feed quirks").
