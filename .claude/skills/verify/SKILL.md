---
name: verify
description: Run the whole v2 path locally the way a user meets it (console, passkey, supervisor, signing machine, a fake OKX) to see a change work beyond the tests.
---

`ops/rehearsal/run.sh` starts every component as its own process from the deploy images and
drives the console in a browser; its header comment lists what it needs and how to start it.

1. Build the three images the header names; a stale image verifies the old code.
2. Give it a scratch PostgreSQL in `REHEARSAL_PG`: it drops and recreates `itemsim`, `mainsim`
   and `signersim` there, so never point it at a database that holds anything.
3. Run it with `REHEARSAL_STRICT=1`, so a wrong report exits non-zero.
4. Read the report it prints and say which steps passed, by name.

Without Docker or a database it cannot run: say so and name what was not verified. Tests
passing is not this check.

The rehearsal plays one strategy, a BTC-USD put seller. A change to another path needs its
own step in `ops/rehearsal/` before this proves it.
