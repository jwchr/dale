# Plan: compare like with like in "How sure are we?" (unusual days)

Asked by Jeff, Dec 4, 2026 (his words, by chat): compare comparable days over the whole history; storm and
flood days "shouldn't count against NJ Transit's on-time performance"; holidays "should only be grouped with
past holidays"; the days around holidays (Christmas Eve, the day before Thanksgiving, Black Friday, the whole
Christmas week) "should only be compared to the same period of last year".

Today (docs/ARRIVAL_CONFIDENCE.md): every arrival goes into one of three groups, weekday, Saturday or
Sunday-holiday, picked from the trip's NJ Transit service calendar. Holidays on a Sunday schedule are mixed
with ordinary Sundays. Black Friday and Christmas week run a weekday schedule, so they are mixed with ordinary
weekdays. Storm days are counted like any other day. History starts Nov 8, 2026, the first day ever saved.

## 1. Day groups

- Ordinary days keep the three groups: weekday, Saturday, Sunday.
- Every date on NJ Transit's holiday list (`src/domain/holidays.ts`, already includes Wednesday before
  Thanksgiving, Black Friday, Christmas Eve, Day After Christmas, New Year's Eve and the other "days around")
  gets its own named group, for example `thanksgiving`, `black-friday`, `christmas-eve`. A named day is
  compared only with the same named day in other years. Reason: Christmas traffic is not MLK Day traffic.
- Christmas week: Dec 24 through Jan 2. Days in it that are not already named form `christmas-week`, split
  into weekday, Saturday and Sunday.
- The group comes from the service date, not the calendar's weekday flags; the schedule NJ Transit ran still
  decides which trip and scheduled time an arrival belongs to (no change there).
- Until a named day has a past year recorded, the card shows "No past <day> recorded yet" instead of a
  number. Unknown is a valid answer (product rule). This year every named day will show that.

## 2. Storm and flood days are left out

- A service date is left out when the National Weather Service had one of these in effect for Bergen,
  Passaic, Essex or Hudson County, or New York County (Manhattan), at any time from 5 AM to 10 PM Eastern:
  Winter Storm, Blizzard, Ice Storm, Flood, Flash Flood or Coastal Flood Warning. Watches, advisories and
  wind warnings do not count (Jeff named snowstorms and floods).
- Source: the NWS alerts Dale already saves once a minute since Nov 26 (no new NWS request). For Nov 8 to
  Nov 25 the build reads NWS once, `api.weather.gov/alerts?area=NJ` and `area=NY` with `start`/`end`
  (checked Dec 4: it answers for that window; it listed no alerts for NJ from Nov 8 to Nov 26). The one
  match so far is Nov 27 (Coastal Flood Warning, 4:16 to 6 AM, Bergen, Essex, Hudson and Manhattan).
- The Worker keeps a small list of left-out dates with the warning name and NWS alert ID (no personal data).
  `/v1/collection` shows the count and the dates.
- A warning can start late in the day, after some arrivals were counted. So a service date is counted only
  once it has ended and its weather check is final (after 4 AM the next day). The builder checks whether the
  hourly fold can wait that long on the hot batches; if not, the day is read back from the archive the way
  the backfill does.
- If the card's day is itself a left-out day, it says "Weather warning today: storm days are left out of
  this history" and still shows the normal-day numbers.

## 3. Rebuilding the counts already made

Today's cells already hold Nov 26 (in Sunday) and Nov 27 (in weekday), and counts cannot be taken back out
of a cell. The rebuild writes a second set of tables (`dale_arrival_rows_v2` and its state) through the
same backfill (new lease, from Nov 8). The card keeps reading the old tables until v2 is done, then
switches. Old tables are removed only after Jeff's OK. The raw archive is not touched. Storage stays under
the 100 MB cap (about 30 MB a year each at full size). The backfill running now keeps going; it fills the
old tables, which stay in use until v2 is done.

## 4. Screens

Only the existing "How sure are we?" card changes: one line saying what it compares with ("Compared with
ordinary weekdays", "Compared with past Thanksgivings", "No past Thanksgiving recorded yet") and the weather
line above. English and Spanish, 12-hour times. A screenshot of the rough version goes to Jeff before it
is built (design check).

## 5. Tests and checks

- Unit: every named day in 2026 and 2027 lands in its group; Christmas week split; Nov 27 left out;
  a warning at 11 PM does not leave the day out; a 4:59 AM end does not; Manhattan-only counts.
- Backfill: v2 replay from fixtures counts Nov 26 under `thanksgiving`, leaves Nov 27 out, and a second
  replay adds nothing.
- Sensitivity: break the group rule on purpose and confirm the tests fail.
- e2e: card text in both languages for an ordinary day, a named day with no history, a warning day.

## 6. Risk and release

Risky (Worker and history counts): Codex reviews the plan and the code, plus CodeRabbit and Neon. The
Worker deploy and the v2 backfill need Jeff's OK, after the current backfill lease is cleared. No extra
NJ Transit requests, no new vendor, no cost.

## Checked before building

- NWS alerts API (api.weather.gov, NOAA, public domain, free, no key): already saved by Dale; the `start`/
  `end` query answered for Nov 8 to Dec 4 on Dec 4.
- NJ Transit holiday list: already in `src/domain/holidays.ts`; reused, nothing new.
- NCEI Storm Events Database (NOAA): official storm record, but filled in long after the storm (lag not checked here), so not used for
  live days.
