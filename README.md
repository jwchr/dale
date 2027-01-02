# Dale

An independent NJ Transit bus companion for the North Jersey to Manhattan commute: saved trips that open to the next bus with zero taps, NJ Transit's live predictions and bus GPS with the schedule as the fallback, an exact-bus lock, all-day timetables, the Port Authority departure board and gates, and a live train board. English and Spanish.

> Independent app. Not affiliated with or endorsed by NJ Transit or the Port Authority of New York and New Jersey. Data comes from NJ Transit and may not be real time. Check njtransit.com before you rely on it. Add `?demo` to the address for made-up demo data (marked DEMO).

- Live build: https://dale.jeffchristman.com/ (the old address https://jwchr.github.io/dale/ still opens Dale and sends browser tabs on)
- What V1 is: [`docs/V1_CONTRACT.md`](docs/V1_CONTRACT.md) · Decisions: [`docs/DECISIONS.md`](docs/DECISIONS.md) · Status: [`docs/HANDOFF.md`](docs/HANDOFF.md)
- Bus Lock: [`docs/BUS_LOCK.md`](docs/BUS_LOCK.md) · Live bus server: [`docs/LIVE_BUS_PILOT.md`](docs/LIVE_BUS_PILOT.md) · Private history: [`docs/HISTORY_COLLECTION.md`](docs/HISTORY_COLLECTION.md)

## Develop

```sh
npm ci
npm run dev          # http://localhost:5173/?now=2026-11-04T07:50 pins the clock
npm run verify       # type check, unit tests, build, Playwright
npm run timetable -- --built-at <ISO>   # rebuilds the committed public/data/corridor.json from data/t0165/transcription.json
npm run gtfs -- path/to/bus_data.zip   # M2: writes public/data/corridor.json from NJ Transit's feed instead
```

Schedule data was obtained from NJ Transit and is redistributed from Dale's own server, not an NJ Transit server. This information may not be real time. Where the feed leaves a stop's time blank, the build script fills it in and the app shows it as an estimate (`~7:20 AM`).

## License

Dale's own code is under the [MIT License](LICENSE) (copyright jwchr): anyone may reuse it if they keep the copyright notice and the license's permission notice (the full [LICENSE](LICENSE) text), with no warranty. The license covers only Dale's own work. NJ Transit schedule and live data stay under NJ Transit's developer terms, and fonts, map sprites, photos and other third-party assets stay under their own licenses and credits, as noted where each is used.
