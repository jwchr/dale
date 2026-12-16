# Plan: keep raw NJ Transit answers through storage outages longer than 16 minutes

Jeff, Dec 16, 2026: "So if a save failed, don't you know that? And you can figure out a workaround or a backup method." He then answered "Yes" to planning a backup for storage outages longer than 16 minutes. D84 makes saving all raw bus and rail data the P0 priority ("All the data, save all the data.").

## What is already true (checked Dec 16, 2026 on main `7473d931`)
- Each poll's raw answer becomes a gzip original plus a manifest. Its receipt (key and manifest) waits in `state.pending` until the original and the manifest are both confirmed in R2 (`worker/raw-archive.ts`).
- When an R2 upload fails, the original's bytes are kept in the Durable Object's own SQLite (`dale_raw_held`, `worker/raw-held.ts`, live since Dec 12, 3:28 PM ET) and uploaded again when R2 answers. That store holds up to 256 MB (`DURABLE_HELD_MAX_BYTES`, `raw-held.ts:6`) and is charged to the raw share of the daily SQL write counter (`reserveRawWrites`, `worker/history-journal.ts:384`) and the database headroom check (`raw-held.ts:32`).
- The gap: the receipt queue holds at most 32 waiting answers per feed and 256 in all (`raw-archive.ts:60,380`), and at most 192 KB of receipts (`raw-archive.ts:401`). With a poll about every 30 seconds, an R2 outage longer than about 16 minutes fills a feed's 32 places, and every newer answer for that feed is dropped before it is compressed and counted as `missing`. The held bytes store is never reached for these answers.
- Live counters at about 3 AM ET Dec 16 (`/v1/collection`): `missing` 110, all from before the durable hold went live; `heldSaved` 14, `heldNow` 0, `pending` 0, `stuck` 0. R2 errors seen this week (codes 10001 and 10043, and timeouts) each lasted minutes, not 16+, so nothing was lost since Dec 12. A longer outage would lose data today.

## What changes
1. **Overflow instead of drop.** When any of the three queue limits is reached (a feed's 32 places, the 256 places in all, or the 192 KB receipt checkpoint), the answer is still compressed and its manifest built. Its gzip bytes go into the existing `dale_raw_held` table under its normal R2 key, and its key and manifest go into a new small table `dale_raw_overflow(key PRIMARY KEY, feed, received_at, manifest)` in the same Durable Object, in one SQL transaction. The secret check, the size check and the "same answer as last time" check run first, as today.
2. **Oldest first.** While any answer for a feed waits in the overflow, newer answers for that feed also go to the overflow, so the archive keeps arrival order. Each poll, before new answers are taken, the oldest overflow entries move into `state.pending` only while all three limits have room (under 32 for that feed, under 256 in all, under 192 KB of receipts). A moved entry is an ordinary pending receipt whose bytes are already held, so the existing reconcile path uploads the original from the held copy, writes the manifest and reads both back. Moving never repeats, so no hourly ledger counts an answer twice: a key already in `state.pending` or `state.stuck` is never picked, and only rows without a `promoted` mark are picked. The pending checkpoint is saved first and the mark second, so a crash between them leaves a key that is pending but unmarked, which the first rule still skips. The row stays (marked) until the R2 readback succeeds; then the held bytes and the overflow row are removed together in one SQL transaction, so a crash leaves both or neither. The stuck path removes both the same way when it saves a stuck item. After a restart, a marked row whose key is in neither `state.pending` nor `state.stuck` is unmarked and moved again; the R2 write is idempotent (same key, same bytes).
3. **Budget.** An overflow entry reserves its R2 bytes and operations once, when it moves into pending (the same `credit()` call new originals use), never while R2 is down and never again for the same key; retries after that use the existing recovery cost path. Saving into the overflow reserves SQL write units through `reserveRawWrites` (chunks plus one manifest row). Nothing new is paid: same account, same Durable Object, same daily write counter, no new vendor.
4. **Hourly ledgers.** An hour's ledger does not close while an answer from that hour waits in the overflow (`closingHours`, `raw-archive.ts:508`, also checks the overflow table), so every hour's ledger counts all of its answers.
5. **Limits stay.** Overflow and held bytes share the existing 256 MB cap, the raw write share and the database headroom. Only when the overflow itself cannot save (cap reached, write share used up, headroom too low) is an answer counted as `missing`, with the reason recorded as an error code (`overflow:limit`, `overflow:budget`). The 24 MB memory fallback is not used for overflow: an answer that cannot be saved durably is counted lost, not kept where a restart would lose it silently.
6. **Status.** `/v1/collection` `rawArchive` gains `overflowNow` (entries waiting) and `overflowSaved` (entries that reached R2 after waiting). Totals only, no keys or bodies.

## How long it covers
The R2 archive grows about 1.6 to 2.6 GB a day (gzip), about 1.1 to 1.8 MB a minute on average; the first minutes of the 12 PM ET hour on Dec 16 measured about 2.2 MB a minute (8 polls, 8.7 MB gzip, `/v1/collection` hourly ledger). 256 MB therefore covers about 2 to 4 hours of a complete R2 outage on top of the first 16 minutes in the queue. Write units: about 2 per answer, a few thousand for a 3-hour outage, against a daily budget of 1,000,000 (`history-journal.ts:25`). A longer outage still loses data once the cap is reached, and the counters say so.

## Not in this plan
- Raising the 256 MB cap or the Durable Object storage (each costs storage and needs its own decision).
- Answers that NJ Transit itself fails to send (source errors) stay counted as `sourceErrors`; there is nothing to save.
- The path where the R2 byte budget is used up for the day is unchanged.

## Tests first (each fails on today's code)
- A feed with 32 pending receipts and R2 failing: the 33rd answer is saved in the overflow, `missing` stays the same, `overflowNow` is 1.
- R2 comes back: overflow entries move into pending oldest first, their originals are uploaded from the held bytes, the manifest is written and read back, the held row and overflow row are removed, `overflowSaved` counts them, and the R2 object bytes match the original answer (checksum).
- The receipt checkpoint at 192 KB, and the 256 total with every feed under 32: the next answer goes to the overflow, not to `missing`; draining waits until all three limits have room.
- No double move: an entry already in pending is never moved again and its R2 credit is reserved once; a crash between upload and cleanup leaves the held bytes and the overflow row both present (or both gone), and the next start finishes the job.
- Order: while a feed has overflow entries, a newer answer never reaches pending ahead of an older one.
- Cap reached, write share used up, or headroom low: the answer is counted `missing` with `overflow:limit` or `overflow:budget`, and nothing half-written stays (no overflow row without held bytes, or the reverse).
- A restart (new Durable Object instance) with overflow entries: they are found and drained.
- A restart between moving into pending and the R2 readback, and between the checkpoint and the mark: each answer is saved once and counted once in its hour's ledger.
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
