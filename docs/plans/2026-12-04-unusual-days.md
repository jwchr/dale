# Plan: compare like with like in "How sure are we?" (unusual days)

Asked by Jeff, Dec 4, 2026 (his words, by chat): compare comparable days over the whole history; storm and
flood days "shouldn't count against NJ Transit's on-time performance"; holidays "should only be grouped with
past holidays"; the days around holidays (Christmas Eve, the day before Thanksgiving, Black Friday, the whole
Christmas week) "should only be compared to the same period of last year".

Today (docs/ARRIVAL_CONFIDENCE.md): every arrival goes into one of three groups, weekday, Saturday or
Sunday-holiday, picked from the trip's NJ Transit service calendar. Holidays on a Sunday schedule are mixed
with ordinary Sundays. Black Friday and Christmas week run a weekday schedule, so they are mixed with ordinary
weekdays. Storm days are counted like any other day. History starts Nov 8, 2026, the first day ever saved.
Measured Dec 4 on `/v1/collection`: 46,532 cells in 15.0 MB (about 320 bytes a cell), cap 100 MB.

## 1. Day groups

- Ordinary days keep the three groups and their cells: weekday, Saturday, Sunday.
- Every date on NJ Transit's holiday list (`src/domain/holidays.ts`: Wednesday before Thanksgiving, Black
  Friday, Christmas Eve, Day After Christmas, New Year's Eve and the other days around holidays) is a named
  day, compared only with the same named day in past years. Reason: Christmas traffic is not MLK Day traffic.
- One name per date. `njtHolidaysIn` can give one date two names (2026: Friday Before New Year's falls on
  Christmas Day, Friday Before July 4 on July 3; 2027: Friday Before Christmas on Christmas Eve, Friday Before
  New Year's on New Year's Eve). Priority: the holiday itself, then its eve or day after, then "Friday
  before". The holiday list itself stays NJ Transit's; this plan adds no dates to it.
- Christmas week: Dec 24 through Jan 2. Days in it that are not named are `christmas-week` days, compared
  only with Christmas-week days of the same kind (weekday, Saturday, Sunday) in past years.
- A named or Christmas-week day is matched trip by trip (same route, direction, stop and scheduled minute),
  so a fixed-date day that falls on a weekend one year and a weekday the next only matches the trips both
  years actually ran. No match means "not enough past data", never a guess.
- The group comes from the service date in Eastern time, not the calendar's weekday flags; the schedule NJ
  Transit ran still decides which trip and scheduled time an arrival belongs to (no change there).
- Until a past year exists, the card says "No past Thanksgiving recorded yet" (each named day and the
  Christmas-week group get their own written English and Spanish text, no fill-in-the-blank plurals).
  Unknown is a valid answer (product rule). This year every named and Christmas-week day shows that.

## 2. Storage: unusual days are stored by day, not as cells

A full set of cells per named day would cost about one day's grid (roughly 25,000 cells, 8 MB) for each of
about 30 named and Christmas-week days a year, well over the 100 MB cap. Instead:
- Ordinary days stay in cells (`dale_arrival_rows_v2`, same layout as today, about 30 MB a year).
- Each named or Christmas-week service date is one row holding that day's arrivals as compact pairs
  (cell key, delay in seconds), about 100 KB a day, about 4 MB a year. The card reads the few same-named
  rows from past years and works out the numbers when asked.
- While v1 and v2 both exist, the builder reports their measured sizes on `/v1/collection`; v2 stops at its
  own cap with v1, so the total stays under 100 MB. Old tables are removed only after Jeff's OK.

## 3. Storm and flood days are left out

- Which warnings: Winter Storm, Blizzard, Ice Storm, Flood, Flash Flood or Coastal Flood Warning (Jeff named
  snowstorms and floods). Watches, advisories and wind warnings do not count.
- Where: an explicit list of NWS forecast zones and county codes for Bergen, Passaic, Essex and Hudson
  Counties and New York County (Manhattan), confirmed from `api.weather.gov/zones` when built and kept in
  code with a test. No name or text matching.
- When: only alerts with status "Actual" count. Updates and cancellations of the same warning are followed
  to the last message; a cancelled warning ends when it was cancelled. A warning is in effect from its onset
  (effective if no onset) to its ends (expires if no ends). A service date is left out when a warning was in
  effect for those places at any time from 5 AM to 10 PM Eastern that date.
- Source from Nov 26 on: the NWS alerts Dale already saves every minute (`nws-alerts`, area NJ and NY, so
  Manhattan is included). Before Nov 26: NWS's own alert service keeps only about 7 days (checked Dec 4: its
  oldest reply was Nov 27), so it cannot prove Nov 8 to 25 was clear. That window was checked once, by hand,
  in the Iowa State University archive of NWS warnings (all warnings from the NWS Upton office, which covers
  all five counties). It shows none of these warnings for those places Nov 8 to 25. The result is kept in the
  repo as a fixed list with its source; nothing calls that archive at run time.
- Correction to the first draft: the only qualifying warning so far is a Coastal Flood Warning from 7 AM
  Nov 26 to 4:16 AM Nov 27 (Eastern Bergen, Hudson, Eastern Essex, Manhattan). So Nov 26 (Thanksgiving) is
  left out; Nov 27 is counted, because the warning ended before 5 AM. The builder confirms this against
  Dale's own saved alerts.
- Each date's verdict (left out or not, warning names and NWS IDs, source) is worked out once and saved.
  `/v1/collection` shows only the count of left-out days (public endpoints show totals only).

## 4. Counting a day only when it is finished

- A warning can start late in the day, after some arrivals were counted. So v2 counts a service date only
  after it ends: one daily step at 5 AM Eastern (America/New_York, which handles daylight saving's 23- and
  25-hour days and leaves an hour after the last overnight trips) reads yesterday's finished arrivals from
  the private archive the same way the backfill does. One code path for backfill and daily counting; nothing
  waits in the 6-hour hot table.
- Crash or retry never double counts: each service date is marked done in the same write as its last
  counts, using the backfill's existing step journal, and a done date is skipped.

## 5. Rebuild and switch

- The v2 backfill (its own lease, from Nov 8) covers every service date up to the day before the v2 daily
  step's first date; the daily step covers that date onward. That first date is fixed when the v2 backfill
  starts and saved in its state, so no date is missed or counted twice.
- Before the card switches to v2, a check compares, for every service date, the arrivals v2 counted with
  the arrivals in the archive for that date (left-out dates must show zero). Any difference blocks the
  switch and is listed.
- The current backfill keeps filling the old tables, which the card uses until the switch. The raw archive
  is never touched.

## 6. Screens

Only the existing "How sure are we?" card changes: one line saying what it compares with ("Compared with
ordinary weekdays", "Compared with past Thanksgivings", "No past Thanksgiving recorded yet"). On a day with
one of these warnings in effect now (read from the latest saved alerts, not the next-day verdict) it adds
"Weather warning today: storm days are left out of this history". It still shows that day's own group:
ordinary numbers for an ordinary day, the named day's past years, or "No past ... recorded yet". English and
Spanish, 12-hour times. A screenshot of the rough version goes to Jeff before it is built (design check).

## 7. Tests and checks

- Day groups: every named day in 2026 to 2028 gets exactly one name, including Dec 25, 2026, Jul 3, 2026,
  Dec 24 and Dec 31, 2027; Christmas-week split; Eastern service date for trips past midnight.
- Weather: Nov 26 left out and Nov 27 counted; a warning issued Thursday with onset Friday 6 AM leaves only
  Friday out; a warning from 11 PM does not count; one ending at 4:59 AM does not; a cancelled warning ends
  at its cancel time; Test or Exercise alerts are ignored; a missing ends falls back to expires;
  Manhattan-only counts; a zone outside the list does not.
- Daily step: the step runs at 5 AM Eastern on the daylight-saving change days; a crash mid-step and retry
  counts each arrival once.
- Backfill and switch: v2 replay from fixtures counts Nov 26 as left out, a second replay adds nothing, the
  check blocks the switch when one date is missing.
- Sensitivity: break the group priority and the cancel rule on purpose and confirm the tests fail.
- Size: a year of fixtures stays under the cap with v1 and v2 side by side.
- e2e: card text in both languages for an ordinary day, a named day with no history, a warning day.

## 8. Risk and release

Risky (Worker and history counts): Codex reviews the plan and the code, plus CodeRabbit and Neon. The
Worker deploy and the v2 backfill need Jeff's OK, after the current backfill lease is cleared. No extra
NJ Transit requests, no new vendor, no cost; NWS calls stay as they are.

## Checked before building

- NWS alerts API (https://www.weather.gov/documentation/services-web-api, NOAA, US government, public
  domain, free, no key, maintained by NWS): already saved by Dale every minute since Nov 26. Keeps only about
  7 days, so not usable for older dates.
- Iowa State University Environmental Mesonet NWS warning archive
  (https://mesonet.agron.iastate.edu/vtec/, free, no key, NWS public-domain data, actively maintained):
  used once by hand on Dec 4 for Nov 8 to 25; its result is stored as a fixed list. Not called by Dale.
- NCEI Storm Events Database (https://www.ncdc.noaa.gov/stormevents/, NOAA, public domain): official storm
  record, but filled in months later, so not used.
- NJ Transit holiday list: already in `src/domain/holidays.ts`; reused, nothing new.
