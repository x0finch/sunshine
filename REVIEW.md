# Review

A finding is a way this change breaks one of these, with the file and line that shows it:

- An order reaches the venue without a human's passkey approval at the signing machine.
- A plaintext key, or a master key, is read, logged or stored by anything but the signing
  machine (trade keys) or the process manager (read-only keys).
- The platform decides something for a strategy: what it may trade, a limit, a price, a
  setting, or text that names one strategy.
- An approved strategy behaves differently after a platform upgrade it did not ask for.
- The signing machine loosens by itself, or a close can trade more than the venue's position.
- A failure of the main database, a dashboard or an alert blocks or breaks an order.
- An applied SQL migration, `packages/ui`, a lockfile or `routeTree.gen.ts` is edited by hand.
- A test is skipped, deleted or loosened, or asserts a mock's wiring instead of what an
  outsider observes.
- A comment or description says something the code beside it does not do.

Leave to CI what CI checks: formatting, lint, types, failing tests.
At most five nits, after the findings.
