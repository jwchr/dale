# Fast chargers (the Charge tab, D132)

- **Who owns what:** `src/charge/` is a module of its own, built and managed from Jeff's Dale Drive chat. The rest of Dale only shows the tab, passes on its question, and holds the shared types in `src/domain/chargers.ts`.
- **Data:** station list and prices from DCFC Tracker, kept by the private Dale Drive Worker with its key. Dale's Worker reaches it over the `CHARGERS` service binding, one named entrypoint (`NearbyChargers`, method `nearby`), so nothing else of Dale Drive, the car included, is in reach. The deploy check refuses any other shape of that binding.
- **`POST /v1/chargers`** with `{ lat, lon, miles, leaveOutNyc, order }` in the body: `miles` is 1 to 25 and `order` is `cheapest` or `nearest`. It answers `{ at, rows }` with at most 40 stations and only the fields named in `src/domain/chargers.ts`; `at` is the age of the list. 503 means Dale Drive has no answer.
- **Private:** the place is rounded to about a block, and Dale's Worker neither stores nor logs it.
- **Limits:** one address gets 10 answers a minute, on top of Dale's own limit. DCFC Tracker allows showing prices to an app's own users and bars republishing the list in bulk (dcfctracker.com/developers, Fair use, read Dec 28, 2026 by the Dale Drive chat). The limits slow someone copying the list and cannot rule it out. The list, saved answers and the key never go into this public repository.
- **Order of a release:** Dale Drive's entrypoint must be live before Dale's Worker is deployed, or Cloudflare refuses the upload.
