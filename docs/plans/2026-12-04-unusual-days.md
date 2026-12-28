# Plan: compare like with like in "How sure are we?" (unusual days)

Asked by Jeff, Dec 4, 2026 (his words, by chat): compare comparable days over the whole history; storm and
flood days "shouldn't count against NJ Transit's on-time performance"; holidays "should only be grouped with
past holidays"; the days around holidays (Christmas Eve, the day before Thanksgiving, Black Friday, the whole
Christmas week) "should only be compared to the same period of last year".

**Rewritten Dec 27, 2026.** The history now keeps every arrival with its date (`docs/plans/2026-12-25-arrival-history-by-day.md`),
and answers come from it once `ANSWER_FROM_DAYS` is on (#644). So nothing has to be stored apart, replayed or rebuilt: an unusual day is
left out, or picked, when the card is read. Sections 2, 4 and 5 of the first version (a second set of tables, a daily counting step and a
replay) are gone. The day groups are built and tested since Dec 5 (#419, `src/domain/dayGroup.ts`). The storm rules of that PR
(`src/domain/stormDays.ts`, about 700 lines that follow each warning through its updates) are replaced by a much shorter rule in section 3.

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
- A named or Christmas-week day is compared by stop and hour: the buses of the same route, direction and day type at the same stop in the same
  scheduled hour, on the matching days of past seasons. One bus a year would never be enough, and the timetable changes between years.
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
- **Unusual day:** the app sends `date=YYYYMMDD` to `/v1/arrival-confidence` when `dayGroup` of the card's service date is a named or
  Christmas-week day. The Worker works out the group itself and counts only `isPastSeasonMatch` dates whose weather verdict is clear, like the
  ordinary question. (Thanksgiving 2026 had a flood warning, so the first Thanksgiving that can be compared with is 2027's, in 2028.) A date
  that is ordinary, malformed or outside the schedule's dates is a 400. Only past arrivals of the day type the app names are counted, as without a date.
- **Enough evidence:** an ordinary answer keeps the 5-day minimum. An unusual day needs at least 5 measured buses in that hour from at least one
  past season, and says so ("6 buses between 7 and 8 AM, from 1 past Black Friday"). With no past season at all the answer carries
  `pastSeasons: 0` and the card says "No past Thanksgiving recorded yet". So the comparison starts by itself in November 2027.
- The answer names what it was compared with (`compared`: `ordinary`, or the group's fixed key). The card prints a "Compared with" line only
  when that key is there and is the one it asked for, for ordinary days too, so an older Worker's unfiltered numbers are never labeled as
  filtered. A Worker that does not know `date` refuses it, and the card then says it has no answer.
- Nothing is deleted or rewritten. Taking the rule out again brings the old numbers back.

## 3. Storm and flood days are left out

- **Which warnings:** Winter Storm, Blizzard, Ice Storm, Flash Flood, Coastal Flood, and Flood Warning for an area (Jeff named snowstorms and
  floods). Watches, advisories and wind warnings do not count.
- **Not river gauges:** a Flood Warning for one river gauge (VTEC code `FL.W`; an area warning is `FA.W`) does not count. Three of them on the
  Passaic River have run since Dec 24-25, 2026 with no end given. Counting those would leave out every day for weeks while the roads are open.
  A Flood Warning without a readable code counts, so a storm is never missed for that reason.
- **Where:** the fixed list of NWS forecast zones and county codes for Bergen, Passaic, Essex, Hudson and Manhattan in `stormDays.ts`, confirmed
  from `api.weather.gov/zones`. Any NWS office can issue for them (the river warnings come from Mount Holly, not Upton).
- **When:** Dale already saves NWS's list of active alerts every minute. That list holds only what is in force: a replaced, cancelled or expired
  message is not in it (checked Dec 27, 2026: 52 alerts, none replaced by another in the list). So each minute asks one question: does the list
  hold a qualifying warning for our places, status Actual, not a Cancel, whose start (onset, else effective) has passed and whose end (ends, else
  expires) has not? If yes between 5 AM and 10 PM Eastern, that date is a storm day. Dale never has to follow a warning through its updates.
- **One row per date** (`dale_weather_days`): the names of the warnings seen, and which of the 68 quarter hours from 5 AM to 10 PM had a readable
  list. It is written when a new quarter hour or a new warning name comes, so about 70 writes a day. A list that cannot be read, or a warning
  for our places with an unreadable time, does not mark its quarter hour.
- **The verdict:** left out if a warning was seen. Clear only if 10 PM has passed, the row was not the table's first one, and no more than 2
  quarter hours in a row are missing, the start and end of the day included, so a hole of over an hour never passes. Everything else is not known, and a date with no row is not known.
  A date not known is left out of the answers, counted on `/v1/collection` (`unknownDates`) and listed by the daily real-data check. It is
  settled by adding it to the fixed list in a normal reviewed PR.
- **Fixed list for the past:** Nov 8 to the day before the Worker starts its rows, read from the Iowa State University archive of NWS warnings
  (offices Upton and Mount Holly, all five places). Read on Dec 27, 2026: left out are Nov 26 (Coastal Flood Warning, 7 AM Nov 26 to 4:16 AM
  Nov 27, so Nov 27 counts), Dec 24 and Dec 25 (Flash Flood and area Flood Warnings). All three are holidays already. The starting date is the
  table's first row, so it is not known until the list is extended by that date. The list wins for the dates it covers.
- `/v1/collection` shows only the number of left-out and unknown dates.

## 4. Screens

Only the existing "How sure are we?" card changes: one line saying what it compares with ("Compared with
ordinary weekdays", "Compared with past Thanksgivings", "No past Thanksgiving recorded yet"). When today's row has a storm warning and the
card's service date is today, it adds "Weather warning today: storm days are left out of this history". It appears once the warning has
started, stays for the rest of that day, and until 10 PM is not shown when the last readable list is more than an hour old. After 10 PM the day's record is final, so it stays. The answer carries it
(`stormDate`, today's date), so the app compares it with its own service date: a trip at 1 AM belongs to the day before. English and
Spanish text, 12-hour times. The dashboard's usual range follows the same answer, so on a named or Christmas-week day with no past season it is
not shown. A real screenshot goes to Jeff once it is built (D108).

## 5. Tests and checks

- Day groups: every named day in 2026 to 2028 gets exactly one name, including Dec 25, 2026, Jul 3, 2026,
  Dec 24 and Dec 31, 2027; Christmas-week split; season year (Dec 29, 2026 and Jan 2, 2027 find no past
  season; Jan 2, 2028 finds no past season with only season-2027 data, and with season-2026 data it matches
  Jan 2, 2027, the same named day; Dec 30, 2029, an unnamed Christmas-week Sunday, matches Dec 27, 2026, a
  Sunday, the same kind. Corrected Dec 5, 2026: Jan 2 is a named day, so it never matches an unnamed one);
  Eastern service date for trips past midnight.
- Weather: Nov 26 left out and Nov 27 counted; a warning issued Thursday with onset Friday 6 AM leaves only Friday out; one from 11 PM or one
  that ended at 4:59 AM does not count; an update that dropped Bergen at 4 AM, or a cancel, is simply gone from the next list; Test and
  Exercise alerts are ignored; a missing end falls back to expires; Manhattan alone counts; a zone outside the list does not; a river gauge
  warning does not, an area Flood Warning does, and a Flood Warning with no code does.
- Gaps: lists missing from 6 PM to 11 PM, from 5 AM to 6:20 AM, or for a whole day make the date not known; 30 missing minutes at any time do
  not; a Worker that starts at 5:30 AM never makes that date clear; the clock-change days have all 68 quarter hours.
- Reading: planted arrivals on Black Friday, Dec 28 and a storm day change nothing in an ordinary answer, in the counts, records, N or M; a
  dated question counts past seasons only and never the same season; a date still under way is left out until its 10 PM has passed; a date not
  known is left out and reported; 5 buses in one past season answer and 4 do not; an answer for another group is refused by the app, and an answer
  that names no group gets no "Compared with" line; with no unusual dates the answers equal today's.
- Banner: at 10 AM not shown for a warning that starts at 2 PM, shown at 2 PM and still at 9 PM after it ended at noon or later; not on a card
  for tomorrow, nor on a 1 AM trip of the day before; not when the last list is over an hour old.
- Sensitivity: break the group priority and the river-gauge rule on purpose and confirm the tests fail.
- Speed: the busiest hour with a year of history answers in under 50 ms locally (2 to 3 ms with six months today).
- Live: 284 answers saved before the deploy are compared after it. Every change must come from a left-out date.
- e2e: card text in both languages for an ordinary day, a named day with no history, a warning day.

## 6. Steps and risk

1. Domain: the date rule in both readers, the fixed list of past dates, the shorter storm rule in place of the old one, tests.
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
- Neon's review of this plan (Dec 27) asked for every warning's full message chain in each row. Not needed: NWS's active list already drops
  replaced and cancelled messages, so asking it once a minute gives the same answer with one row of about 100 bytes.
- NCEI Storm Events Database (https://www.ncdc.noaa.gov/stormevents/, NOAA, public domain): official storm
  record, but filled in months later, so not used.
- NJ Transit holiday list: already in `src/domain/holidays.ts`; reused, nothing new.
