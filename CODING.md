# Coding

How code and tests are written. The five design rules are in `CLAUDE.md`.

## Code

- TypeScript only. `bun install`, `bunx vp check`, `bun run --filter @sunshine/<app> test`.
- Names are camelCase. Use explaining variables: one step to a line, no `await` inside an
  expression.
- A state is stored, never derived, and changed only by its machine's owner.
- A comment or description says what the code beside it does.

## Never edited by hand

- A dependency.
- An applied migration, a lockfile, `routeTree.gen.ts`.
- Components copied from elsewhere: `apps/console/src/glass`, `packages/kit/src/ui`. Newer files
  replace them whole.

## Where a test goes

- A rule is tested once, at the lowest level that can hold it.
- A browser is for layout, gestures, going back and forth, and a real signature.
- A drill of what the pages show starts from `pages`; only what crosses the whole system takes
  `drill`.
- Our own front end, back end and engine are the real ones. Only the exchange, Telegram and the
  clock are stood in for.

## How a test is written

- It is never skipped or loosened, and deleted only after showing that another fails for its rule.
- It asserts what an outsider observes, never a mock's wiring.
- It is seen to fail before it is seen to pass.
- It waits for what it expects, or puts the clock forward; never a fixed time.
- It presses nothing that still moves or is busy: a sheet going down, a page coming in, a slide
  whose last signature is not let go of.
- A state that is only passed through is read from the steps that are reported, not looked for.
- It needs no other file to have run, and no order.
- A page and its drills change together, and the drills are run.
