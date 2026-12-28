# Plan: compare like with like in "How sure are we?" (unusual days)

Asked by Jeff, Dec 4, 2026 (his words, by chat): compare comparable days over the whole history; storm and
flood days "shouldn't count against NJ Transit's on-time performance"; holidays "should only be grouped with
past holidays"; the days around holidays (Christmas Eve, the day before Thanksgiving, Black Friday, the whole
Christmas week) "should only be compared to the same period of last year".

**Rewritten Dec 27, 2026.** The history now keeps every arrival with its date (`docs/plans/2026-12-25-arrival-history-by-day.md`),
and answers come from it once `ANSWER_FROM_DAYS` is on (#644). So nothing has to be stored apart, replayed or rebuilt: an unusual day is
left out, or picked, when the card is read. Sections 2, 4 and 5 of the first version (a second set of tables, a daily counting step and a
replay) are gone. The rules for day groups and storm warnings are built and tested since Dec 5 (#419, `src/domain/dayGroup.ts`,
`src/domain/stormDays.ts`).

Today every arrival counts as weekday, Saturday or Sunday-holiday by NJ Transit's service calendar. Black Friday and Christmas week run a
weekday schedule, so they are mixed with ordinary weekdays, holidays with ordinary Sundays, and storm days count like any other day.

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
  only with Christmas-week days of the same kind (weekday, Saturday, Sunday) in past seasons.
- Every named and Christmas-week day has a season year: the year its Dec 24 falls in for Jan 1 and Jan 2,
  otherwise its own year (Dec 24, 2026 through Jan 2, 2027 are all season 2026). "Past years" means an
  earlier season year, never earlier days of the same season (so Dec 29, 2026 never compares with Dec 28,
  2026, and Jan 2, 2027 never with Dec 31, 2026).
- A named or Christmas-week day is matched trip by trip (same route, direction, stop and scheduled minute),
  so a fixed-date day that falls on a weekend one year and a weekday the next only matches the trips both
  years actually ran. No match means "not enough past data", never a guess.
- The group comes from the service date in Eastern time, not the calendar's weekday flags; the schedule NJ
  Transit ran still decides which trip and scheduled time an arrival belongs to (no change there).
- Until a past year exists, the card says "No past Thanksgiving recorded yet" (each named day and the
  Christmas-week group get their own written English and Spanish text, no fill-in-the-blank plurals).
  Unknown is a valid answer (product rule). This year every named and Christmas-week day shows that.

## 2. Reading by date

- `cellFromDays` and `scheduledDays` (`src/domain/arrivalDays.ts`) get one more input: whether a date counts for this question. Both use the
  same rule, so "Measured on N of the last M scheduled weekdays" leaves out the same dates from N and from M.
- **Ordinary question** (no date sent, so every app already installed asks this one): counts dates whose group is ordinary and whose weather
  verdict is clear. Everything else is left out.
- **Unusual day:** the app sends `date=YYYYMMDD` to `/v1/arrival-confidence` only when `dayGroup` of the card's service date is a named or
  Christmas-week day. The Worker works out the group itself and counts only `isPastSeasonMatch` dates whose weather verdict is clear, like the
  ordinary question. (Thanksgiving 2026 had a flood warning, so the first Thanksgiving that can be compared with is 2027's, in 2028.) A date that is ordinary, malformed or
  outside the schedule's dates is a 400. The day type still has to match, so a Sunday schedule is never mixed with a weekday one.
- The answer names what it was compared with (`compared`: `ordinary`, or the group's fixed key). The app shows an answer to a dated question
  only if that key is the one it asked for. A Worker that does not know `date` yet refuses it, and the card then says it has no answer.
- The 5-day minimum stays. A named day comes once a year, so its answer uses all buses in the hour (as weekends do) and says how many past
  years it covers. Nothing before November 2027 can have a past season, so until then the card says "No past Thanksgiving recorded yet"
  without asking the server.
- Nothing is deleted or rewritten. Taking the rule out again brings the old numbers back.

## 3. Storm and flood days are left out

- Which warnings: Winter Storm, Blizzard, Ice Storm, Flood, Flash Flood or Coastal Flood Warning (Jeff named
  snowstorms and floods). Watches, advisories and wind warnings do not count.
- Where: an explicit list of NWS forecast zones and county codes for Bergen, Passaic, Essex and Hudson
  Counties and New York County (Manhattan), confirmed from `api.weather.gov/zones` when built and kept in
  code with a test. No name or text matching.
- When: only alerts with status "Actual" count. Each message in a warning's update chain (other than a
  Cancel) is in effect for the places it lists from the later of its effective and onset times (effective
  if no onset) to the earliest of its ends (expires if no ends) and the next message's effective time. So a
  warning issued Thursday with onset Friday 6 AM starts Friday 6 AM, and an update that drops Bergen at
  4 AM ends the warning for Bergen at 4 AM even if it continues elsewhere. A Cancel message ends the
  warning at its effective time and starts nothing. A service date is left out when any message was in
  effect for those places at any time from 5 AM to 10 PM Eastern that date.
- Source from Nov 26 on: the NWS alerts Dale already saves every minute (`nws-alerts`, area NJ and NY, so
  Manhattan is included). Before Nov 26: NWS's own alert service keeps only about 7 days (checked Dec 4: its
  oldest reply was Nov 27), so it cannot prove Nov 8 to 25 was clear. That window was checked once, by hand,
  in the Iowa State University archive of NWS warnings (all warnings from the NWS Upton office, which covers
  all five counties). It shows none of these warnings for those places Nov 8 to 25. The result is kept in the
  repo as a fixed list with its source; nothing calls that archive at run time.
- The same archive was read again on Dec 27, 2026 for Nov 8 to Dec 27 (its JSON list for the Upton office, filtered to our zones, counties
  and warning types). Four dates are left out: Nov 26 (Coastal Flood Warning, 7 AM Nov 26 to 4:16 AM Nov 27, so Nov 27 counts), and Dec 24, 25
  and 26 (Flash Flood and Flood Warnings; the last, for rivers in Bergen and Passaic, ended 6:58 AM Dec 26). All four are holidays or
  Christmas-week days already. The fixed list in the repository covers every date up to the day the Worker starts its own rows, read the same
  way, and one left-out and one clear date are compared with Dale's own saved alerts.
- A river Flood Warning can last for days while the roads are fine, so it can leave out more days than riders would call stormy. The number
  of left-out dates is on `/v1/collection`; if ordinary days start to go missing this way, that goes to Jeff with the count.
- No guessing on gaps: when Dale's saved alerts have a gap longer than one hour between 5 AM and 10 PM, the date is held: left out of the
  answers and counted on `/v1/collection` (`heldDates`), and the daily real-data check lists it. It is settled by adding the date to the
  fixed list, from the raw archive, in a normal reviewed PR. No admin action is needed.
- From then on the Worker keeps one small row per service date (`dale_weather_days`): the qualifying messages (ID, type, times, places) and
  the longest gap between alert saves. It is updated when the alerts are saved, at most once a minute and only when something changed or 15
  minutes passed, so about 100 writes a day. The verdict comes from that row with `weatherVerdict`, when it is read.
- Handover: the fixed list ends the day before the Worker starts its rows, and wins for the dates it covers. On the starting date the rows miss
  the morning, so the one-hour gap rule holds that date by itself, also when a warning came and went before the start. It stays left out until
  the list is extended by that one date in the next PR. No date is ever clear because nobody looked.
- A date whose 10 PM has not passed counts as "not known yet" and is left out. Its arrivals are saved as always and count from the next
  morning. So one warning late in the day never has to undo anything.
- `/v1/collection` shows only the number of left-out and held dates.

## 4. Screens

Only the existing "How sure are we?" card changes: one line saying what it compares with ("Compared with
ordinary weekdays", "Compared with past Thanksgivings", "No past Thanksgiving recorded yet"). When the saved
alerts show one of these warnings in effect for the listed places at any time from 5 AM to 10 PM of the
service date the card is showing (same rules as section 3; not the next-day verdict) it adds "Weather warning today: storm days are left out of
this history". If the poller's latest alert-save time (when Dale last saved any alerts, not when a
warning was last seen) is more than an hour old, the line is not shown (never a guess). "Service date" is the card's own Eastern service date, so a trip at 1 AM uses the day before, and
before 5 AM the window for a new day has not started, so no line shows for it yet. The card reads
only today's row (section 3), so a warning that ended at noon still shows at 3 PM, and one cancelled before its onset never shows. It still shows that day's
own group:
ordinary numbers for an ordinary day, the named day's past years, or "No past ... recorded yet". English and
Spanish text, 12-hour times. The dashboard's usual range follows the same answer, so on a named or Christmas-week day with no past season it is
not shown. A real screenshot goes to Jeff once it is built (D108).

## 5. Tests and checks

- Day groups: every named day in 2026 to 2028 gets exactly one name, including Dec 25, 2026, Jul 3, 2026,
  Dec 24 and Dec 31, 2027; Christmas-week split; season year (Dec 29, 2026 and Jan 2, 2027 find no past
  season; Jan 2, 2028 finds no past season with only season-2027 data, and with season-2026 data it matches
  Jan 2, 2027, the same named day; Dec 30, 2029, an unnamed Christmas-week Sunday, matches Dec 27, 2026, a
  Sunday, the same kind. Corrected Dec 5, 2026: Jan 2 is a named day, so it never matches an unnamed one);
  Eastern service date for trips past midnight.
- Weather: Nov 26 left out and Nov 27 counted; a warning issued Thursday with onset Friday 6 AM leaves only
  Friday out; a warning from 11 PM does not count; one ending at 4:59 AM does not; a cancelled warning ends
  at its cancel time; an update that drops Bergen at 4 AM leaves the day counted, one that drops it at
  11 AM leaves it out; a 2-hour alert-saving gap holds the verdict; Test or Exercise alerts are ignored; a missing ends falls back to expires;
  Manhattan-only counts; a zone outside the list does not.
- Reading: planted arrivals on Black Friday, Dec 28 and a storm day change nothing in an ordinary answer, in the counts, records, N or M; a
  dated question counts past seasons only and never the same season; a date still under way is left out until its 10 PM has passed; a held
  date is left out and reported; the date the Worker starts its rows is held, with a warning that ended before the start planted in the archive; an answer for another group is refused by the app; with no unusual dates the answers equal today's.
- Banner: shown for a warning from 2 PM today and, at 3 PM, for one that ended at noon; a 1 AM trip uses the previous service date; the card reads one row, never a scan of saved alerts; a warning cancelled before its onset, or an Update that drops our counties before 5 AM, leaves no line; not for one that ended at 4:59 AM, not when saved alerts
  are over an hour old.
- Sensitivity: break the group priority and the cancel rule on purpose and confirm the tests fail.
- Speed: the busiest hour with a year of history answers in under 50 ms locally (2 to 3 ms with six months today).
- Live: 284 answers saved before the deploy are compared after it. Every change must come from a left-out date.
- e2e: card text in both languages for an ordinary day, a named day with no history, a warning day.

## 6. Steps and risk

1. Domain: the date rule in both readers, the fixed list of past dates, tests.
2. Worker: the weather rows, `date` on the endpoint, counts in health. Risky: two outside reviews.
3. App: the "Compared with" line, the "no past" texts and the warning line; screenshot to Jeff.

No extra NJ Transit or NWS requests, no new vendor, no cost. The deploy follows the usual risky-change rules.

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
