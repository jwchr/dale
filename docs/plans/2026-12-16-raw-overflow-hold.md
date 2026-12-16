# Plan: keep raw NJ Transit answers through storage outages longer than 16 minutes

Jeff, Dec 16, 2026: "So if a save failed, don't you know that? And you can figure out a workaround or a backup method." He then answered "Yes" to planning a backup for storage outages longer than 16 minutes. D84 makes saving all raw bus and rail data the P0 priority ("All the data, save all the data.").

## What is already true (checked Dec 16, 2026 on main `7473d931`)
- Each poll's raw answer becomes a gzip original plus a manifest. Its receipt (key and manifest) waits in `state.pending` until the original and the manifest are both confirmed in R2 (`worker/raw-archive.ts`).
- When an R2 upload fails, the original's bytes are kept in the Durable Object's own SQLite (`dale_raw_held`, `worker/raw-held.ts`, live since Dec 12, 3:28 PM ET) and uploaded again when R2 answers. That store holds up to 256 MB (`DURABLE_HELD_MAX_BYTES`, `raw-held.ts:6`) and is charged to the raw share of the daily SQL write counter (`reserveRawWrites`, `worker/history-journal.ts:384`) and the database headroom check (`raw-held.ts:32`).
- The gap: the receipt queue holds at most 32 waiting answers per feed and 256 in all (`raw-archive.ts:59-60`, checked at `:380`), and at most 192 KB of receipts (`:401`). With a poll about every 30 seconds, an R2 outage longer than about 16 minutes fills a feed's 32 places; every newer answer for that feed is then dropped before it is compressed (the 32 and 256 checks) or right after (the 192 KB check) and counted as `missing`. The held bytes store is never reached for these answers.
- Live counters at about 3 AM ET Dec 16 (`/v1/collection`): `missing` 110, all from before the durable hold went live; `heldSaved` 14, `heldNow` 0, `pending` 0, `stuck` 0. R2 errors seen this week (codes 10001 and 10043, and timeouts) each lasted minutes, not 16+, so nothing was lost since Dec 12. A longer outage would lose data today.

## What changes
1. **Overflow instead of drop.** In `capture()`, the overflow branch sits where the answer would be dropped for a full queue (a feed's 32 places, the 256 in all, or the 192 KB receipt checkpoint), but only after the checks that run today: the "already waiting" check (which also looks in the overflow table, so a redelivered answer is acknowledged, not inserted twice), the secret check (`:383`), the same-answer check (`:388`), compression and the manifest. An overflowed answer updates `last`, `lastAt` and `records` like a saved one, calls `onAccepted()` once its overflow save is committed, and drops its board sightings with `boardLost()` (board rows only travel with pending receipts).
2. **One atomic save.** A new `saveOverflow()` in `raw-held.ts` writes the gzip chunks into `dale_raw_held` and the key and manifest into a new table `dale_raw_overflow(key PRIMARY KEY, feed, received_at, manifest)` (index on `feed, received_at`) inside one `transactionSync`, after one write reservation through `reserveRawWrites` covering every row and index write. The 256 MB cap and the database headroom count the manifest bytes as well as the gzip bytes.
3. **The overflow is a spool in front of pending.** Each poll, only when R2 is not in its backoff wait (`now >= recoverAfter`) and after this poll's recovery has run, entries move from the overflow into `state.pending`: oldest first within each feed, a feed at 32 never blocking other feeds, and only while the 256 total and the 192 KB receipt cap have room. While a feed has overflow entries, its new answers go to the overflow too, so each feed keeps arrival order. A moved entry joins the poll's new receipts, so it is saved by the same `checkpoint()` (the early return at `:511-514` also counts moved entries). Right after that checkpoint is saved, the moved overflow rows are deleted; their held bytes stay, and from then on they are ordinary pending receipts whose originals the existing held-copy path uploads, reads back and removes (`restore`, `:198-212`). Keys already in `state.pending` or `state.stuck` are never moved, so a crash between the checkpoint and the row delete moves nothing twice: the next poll just deletes the leftover row. If deleting the rows is refused for budget, they stay and are deleted on a later poll. A moved entry that later fails reconcile follows today's pending rules; it is never moved again because its row is gone.
4. **Budget.** Moving reserves R2 bytes once: `credit(gzipBytes + 4096, 0, 0, now, keepBytes)`, with `keepBytes` counting every ledger still open including the hours of moved entries. It reserves no operations: the uploads, manifest and readbacks are paid by the existing recovery cost (`recoveryCost`, `:302`) like any held original, so nothing is charged twice. Saving into the overflow pays SQL write units only. Nothing new is paid: same account, same Durable Object, same daily write counter, no new vendor.
5. **Hourly ledgers.** An hour's ledger does not close while an answer from that hour waits in the overflow (`closingHours`, `:508`, also checks the overflow table), so every hour's ledger counts all of its answers, once.
6. **Limits stay.** Overflow and held bytes share the existing 256 MB cap, the raw write share and the database headroom. Only when the overflow itself cannot save (cap reached, write share used up, headroom too low) is an answer counted as `missing`, with the reason recorded as an error code (`overflow:limit`, `overflow:budget`). The 24 MB memory fallback is not used for overflow: an answer that cannot be saved durably is counted lost, not kept where a restart would lose it silently.
7. **Status.** `/v1/collection` `rawArchive` gains `overflowNow` (entries waiting in the overflow) and `overflowSaved` (entries that left it for pending). Overflow bytes live in `dale_raw_held`, so `overflowNow` entries are also counted in `heldNow`, and their later uploads in `heldSaved`. Totals only, no keys or bodies.

## How long it covers
The R2 archive grows about 1.6 to 2.6 GB a day (gzip), about 1.1 to 1.8 MB a minute on average; the first minutes of the 12 PM ET hour on Dec 16 measured about 2.2 MB a minute (8 polls, 8.7 MB gzip, `/v1/collection` hourly ledger). 256 MB therefore covers about 2 to 4 hours of a complete R2 outage on top of the first 16 minutes in the queue. Write units: about 6 per answer (chunk rows, the manifest row and their indexes); even 20 answers a minute for 4 hours is under 30,000, about 3% of the daily budget of 1,000,000 (`history-journal.ts:25`). A longer outage still loses data once the cap is reached, and the counters say so.

## Not in this plan
- Raising the 256 MB cap or the Durable Object storage (each costs storage and needs its own decision).
- Answers that NJ Transit itself fails to send (source errors) stay counted as `sourceErrors`; there is nothing to save.
- The path where the R2 byte budget is used up for the day is unchanged.

## Tests first (each fails on today's code)
- A feed with 32 pending receipts and R2 failing: the 33rd answer is saved in the overflow, `missing` stays the same, `overflowNow` is 1, `onAccepted` runs once, `last` and `records` update.
- The 256 total with every feed under 32, and the 192 KB receipt cap: the next answer goes to the overflow, not to `missing`.
- R2 comes back: more than 8 entries drain over several polls, oldest first per feed; each original is uploaded from the held bytes, its manifest written and read back, the held rows removed, and the R2 object matches the original answer (checksum). Each answer is counted once in its hour's ledger.
- No moves while R2 is in its backoff wait; no moves past 256 in all or 192 KB of receipts.
- Head of line: a feed with 32 pending does not stop another feed's overflow entries from moving.
- Order: while a feed has overflow entries, a newer answer never reaches pending ahead of an older one.
- A moved entry whose reconcile returns false is counted `missing` once and never moved again.
- R2 fails in the middle of a drain, then a restart: nothing is saved or counted twice; a leftover overflow row whose key is pending is deleted, not moved.
- A restart with entries still in the overflow: they are found and drained.
- A redelivered answer that already waits in the overflow is acknowledged, not inserted again.
- Cap reached, write share used up, or headroom low: the answer is counted `missing` with `overflow:limit` or `overflow:budget`, and nothing half-written stays (no overflow row without held bytes, or the reverse).
- An hour with overflow entries does not close its ledger; it closes after they are saved, with the right counts.
- A secret in the answer is still refused before anything is saved.
- The owner probe: refused without the owner token; with it, exactly one answer goes to the overflow and later drains; it never drops or delays any other answer.

## Release
Worker change and history collection: risky. Reviews: CodeRabbit, Neon and Codex on this plan and on the code PR. Deploy needs Jeff's OK in chat. Production evidence, collected without causing an outage:
- Right after deploy: `/v1/collection` shows `overflowNow` 0 and `overflowSaved` 0, and `missing`, `heldNow` and `stuck` unchanged.
- One owner-only probe (behind the existing owner token, off by default, one answer per call): the next answer of one feed takes the overflow path even though the queue has room. Evidence: `overflowNow` goes to 1, then back to 0 on a later poll; `overflowSaved` goes up by 1; the R2 object for that key exists and its checksum matches its manifest; `missing` does not change.
- The next real R2 error burst (codes 10001 and 10043 come several times a week): record the counters before and after; `missing` must not rise. A natural 16-minute outage may not happen for weeks, so the probe is the proof the full path works in production.

## Checked before building
- A failed R2 `put` from the Worker comes back to our code as an error (codes 10001 and 10043 and timeouts in our own counters, Dec 3 to 16); R2 keeps nothing for us to retry later, so the backup has to be ours.
- Cloudflare Queues could hold failed writes, but messages are limited to 128 KB (developers.cloudflare.com/queues/platform/limits), smaller than many raw answers (a bus `getTripUpdates` answer is about 0.9 MB gzip: 7.3 MB for 8 answers in the Dec 16 12 PM ET ledger), and it would add a second paid product. Not used.
- Durable Object SQLite storage is already in use for the held bytes (`raw-held.ts`), with tested limits and accounting; reusing it adds about 100 lines instead of a new system.
- Workers KV is eventually consistent and charges per write; it would not give a confirmed save before the answer is accepted. Not used.
