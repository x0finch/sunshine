---
name: verify
description: Run the whole of v3 locally the way a user meets it (console, passkey, signing page, engine, a stand-in for OKX) to see a change work beyond the tests.
---

`pnpm --filter @sunshine/e2e test` builds the pages, starts the Worker, the signing page and the
engine as they are deployed, and drives them in a browser with a passkey in software.

1. Run it as root: the engine confines package code, and does not start it otherwise.
2. Set `SHOTS` to a directory for screenshots, and look at the ones your change touches.
3. Set `CHROMIUM` where Playwright cannot download its own browser.
4. Say which drills passed, by name.

A change to a path no drill walks needs its own drill in `apps/e2e/test/` before this proves it.
Run it once the change is complete, not after every step.
