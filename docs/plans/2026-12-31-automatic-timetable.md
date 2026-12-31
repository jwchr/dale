# Dale takes NJ Transit's new bus timetable by itself (D145)

**Why.** NJ Transit replaces its bus timetable file about once a week. Until now a chat noticed, asked Jeff, and ran the switch by hand (D68). On Dec 31, 2026 the new file blocked a server update until he answered. Jeff: "When ng transit comes off the new timetable, shouldn't you just auto load it instead of waiting for me to say okay?"

**Done means:** a new file reaches riders the next night, between 2 and 4 AM Eastern, with nobody doing anything; a night that goes wrong changes nothing or says so; and `check:real` turns red when the switch fails or stops looking.

## How
A new workflow, `bus-timetable.yml`, starts the same three reviewed runs of `live-worker.yml` that a person starts now, in the same order, and reads their answers:

1. `schedule-check` (read only): is NJ Transit's file the one Dale serves (`sameSourceFile`)? If so, stop, green.
2. `qualify-enabled` (read only): the current Worker version and timetable. The timetable must be the one step 1 compared with, or it stops.
3. `rollover-enabled` with those two pins.

`live-worker.yml` (but for its opening comment) and the deploy scripts do not change, so every gate in `docs/HISTORY_COLLECTION.md` still decides: coverage, end date, corridor lines, capacity, exact version, proof after the upload. A refusal leaves the old timetable in place.

**Time.** GitHub starts timed runs 3 to 8 hours late here (measured Dec 27 to 31), so no single time works. The workflow is started many times from the afternoon on. A run that starts in the four hours before 2 AM waits for it (a job may last six hours, so the night the clocks go back still fits; the night they go forward it begins at 3 AM); one between 2 and 3:20 AM goes at once; any other stops, green. The time is read again right before the switch, which does not begin after 3:35 AM, and the deploy itself refuses to change anything from 3:50 AM. One look runs at a time and one waits.

**Looks.** Only a timed run that started in those hours counts as a look, by its start time, so one that stopped at once hides nothing. After a good look the next one that night stops without asking NJ Transit. After a failed one it tries again, at most twice more; and since a switch can go in and then fail its proof, that second look also runs `qualify-enabled` when the file is already the newest, and is green only if the server is well. A look does not begin a step while somebody's own deploy runs or waits, so it never pushes one out. Started by hand it looks right away, and switches only in the night hours.

**Rights.** The job holds no NJ Transit or Cloudflare secret. Its only right is starting and reading this repository's own workflows (`actions: write`), as `train-timetable.yml` has. It runs only on main, installs no package, and passes on only a version and a timetable key that match a strict pattern.

**When it goes wrong.** `check:real` reads this workflow's public runs: red when the last night's look failed, or when no look finished in three nights. It reads them with the run's own token (`actions: read`), and is red when GitHub does not answer. The task that reads that check already emails Jeff.

## What can go wrong
- **A rider following a bus at 2 AM may have to pick it again.** Few buses run then; it is why the window is 2 to 4.
- **Merged server code not yet deployed goes out with the timetable.** It passed the merge gate, and Jeff's rule is that such work is put live anyway. The builder still deploys and checks his own changes the same day.
- **A deploy by hand at the same time.** `live-worker.yml` runs one at a time, and a changed version makes the pinned switch refuse.
- **The switch works but its proof fails**, as on Dec 31. The run is red, and the next look is green only when `qualify-enabled` finds the server well.
- **NJ Transit publishes a bad file.** The gates refuse a gap in the next six days, an earlier end date or missing lines. A wrong day inside a good file is what the holiday tables in `check:real` look for, three times a day, as now.

## Checked before building
- A longer job inside `live-worker.yml` that does all three steps: fewer runs, but it rewrites the pin checks every deploy depends on. Not used.
- Cloudflare's own timer starting the run: on time, but needs a GitHub token stored on the server, a new secret Jeff would have to make. Not used.
- The Mac's timer: on time, but only while the Mac is awake and signed in. Not used.
- GitHub's documented request for starting a run now returns the run's number (`return_run_details`; tried here Dec 31), so no library is needed.

## Tests
Unit tests with a made-up GitHub: the hours on both sides of the clock change; unchanged file; new file, with the exact pins passed on; each step failing; an answer without a readable pin; the pins disagreeing; a run that never ends; a second look the same night. A test reads the workflow file for its rights, branch and lack of secrets. Then one real look by hand with today's file (expected: unchanged), and the first real night.
