# How to use Dale (one page)

En español: [HOW-TO.es.md](HOW-TO.es.md).

Dale shows when your NJ Transit bus is coming, from North Jersey to Manhattan and back. It is a free, independent household app, not an NJ Transit app.

## Open it
- Go to `dale.jeffchristman.com` (it opens https://jwchr.github.io/dale/) in Chrome (Android) or Safari (iPhone).
- Add it to your Home Screen so it opens like an app. On iPhone, alerts while the phone is locked work only from the Home Screen (iOS 16.4 or later).
- The version and update time are shown at the top of the main screens (not while the schedule first loads).

## The five tabs at the bottom
| English | Español | What it is for |
|---|---|---|
| Dashboard | Inicio | Your saved trip and the next buses at your stop |
| Schedules | Horarios | Full-day timetables |
| Routes & stops | Rutas y paradas | Find a stop or a route |
| PABT gates | Puertas PABT | The Port Authority departure board and gates |
| Household | Hogar | Settings, language, look, first-ride help, About & sources |

## Save your trip
1. Tap **Find a stop** (or **Use my location**). The search starts on **To New York**; if you are going to New Jersey, tap **To New Jersey** first. Then pick your stop.
2. Under **Where are you going?** pick where you are headed, then tap **Save trip**. The trip is saved on this phone and shows on the Dashboard.
3. On the Dashboard, **To New York** / **To New Jersey** flips your first saved trip. Other saved trips have their own **Reverse** arrow on their card.

## Check your bus
- **Next arrivals** lists the next buses at your stop with minutes to go. At a terminal such as Port Authority it says **Next departures**.
- **Live** means NJ Transit sent a fresh estimate for that bus. **Scheduled** (or **Scheduled only**) means Dale has no fresh live estimate for it, either none came in yet or the last one is too old, so the time is from the timetable.
- The green pill on the live list shows its source, with the age in small type under it: "Live from NJ Transit", "updated 38s ago". Scheduled rows can appear under live ones.
- **Bus not reporting. Not confirmed cancelled.** means the bus stopped sending its position. Dale never calls a bus cancelled unless NJ Transit says so.

## Follow one bus
- Tap a bus to open its details, then tap **Lock onto this bus**. At the stop, tap **I'm waiting at this stop**; when the bus pulls up, tap **Bus arrived**, then **I boarded** when you get on. Dale never switches you to a different bus on its own.
- Stop alerts (chime, voice, vibration, phone notification) are set on the ride screen. For a phone notification, allow notifications when Chrome or Safari asks.
- **Alerts when my phone is locked** is under Household and needs the household code. Turn it on and allow notifications when asked, and check it shows as on before you lock the phone. Those alerts start after you tap **I boarded** on a locked bus and Dale has live GPS for it.

## Port Authority
- **PABT gates** shows the Port Authority departure board, from NJ Transit, for your buses or all buses, with its source and age. A gate shows only when it is posted; "Gate not posted" means it was not posted on the board copy Dale has. If the board's age is old, the gate may have changed since.
- First time there? Open **First time at Port Authority?** on that tab.

## Spanish / Español
- Household → **Language** → **Español**. Every screen changes. **Bilingual button helper** adds the other language under the main buttons.

## If something looks wrong
- Look at the source line and its age. Old data or "Scheduled only" can explain a mismatch.
- Check the sign at the stop or NJ Transit's own app.
- Take a screenshot and tell the app maintainer what you expected and what Dale showed.

## Where the data comes from
NJ Transit schedules and live bus feeds, and NJ Transit's Port Authority departure board. Full list: Household → **About & sources**. Dale may not be real time; it says so when it is not.
