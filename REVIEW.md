# Review

A finding is a way this change breaks one of these, with the file and line that shows it.

## Money

- An order reaches the exchange that the owner did not sign exactly, or is sent twice.
- No answer from the exchange is taken for a no, or an order is asked to be signed again while the
  old request could still arrive.
- A close trades more than the exchange's position, or a strategy, agent or page changes a limit.

## Keys and roles

- A trade key leaves the phone in any form but locked under the passkey, or the page it is opened on
  is deployed without a human's approval.
- Something that lets more happen goes without the owner's passkey, or the engine takes the
  frontend's word for it.
- A viewer or an agent can do more than its role; an endpoint does not name its roles.

## Package code

- Package code runs before the owner approved that exact version.
- It reaches the network, a file or a process that is not its own.
- A strategy reads what its permissions do not name, or one that sees the account fills in a part of
  an outside address.
- A strategy's page reaches the network or anything of the console, does more than ask, or is still
  there when a trade key is typed or opened.

## Failures

- A failure of the frontend or Telegram blocks, repeats or breaks an order.

## Code

- A state is derived instead of stored, or changed by anyone but its machine's owner.
- An applied migration, `packages/kit/src/ui`, a lockfile or `routeTree.gen.ts` is edited by hand.
- A comment or description says something the code beside it does not do.

## Tests

- A test is skipped, deleted or loosened, or asserts a mock's wiring instead of what an outsider
  observes.
- A rule is tested again above the lowest level that can hold it: a drill in a browser for what a
  test of the engine or the back end already fails on.
- A drill starts the whole system (`drill`) for what the pages show of what is there (`pages`), or a
  browser for what needs none. A browser is for layout, gestures, going back and forth, and a real
  signature.
- A test waits a fixed time where it could wait for what it expects, or put the clock forward.
- A drill presses what is still moving or still busy: a sheet going down, a page coming in, a slide
  whose last signature is not let go of take no press.
- A test looks where a thing stands to catch a state it only passes through, where it could read
  the steps that are reported.
- A test needs another file to have run, or the order they run in.
- Something stands in for our own front end, back end or engine where the real one can run. Only the
  exchange, Telegram and the clock are stood in for.
- A page changes and its drills are not changed and run with it.
- A test is removed or folded without showing that another fails once its rule is taken out.
- A package has tests that CI does not run.

Leave to CI what CI checks: formatting, lint, types, failing tests.
At most five nits, after the findings.
