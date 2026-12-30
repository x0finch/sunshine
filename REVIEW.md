# Review

A finding is a way this change breaks one of these, with the file and line that shows it:

- An order reaches the exchange that the owner did not sign exactly, or is sent twice.
- No answer from the exchange is taken for a no, or an order is asked to be signed again while the
  old request could still arrive.
- A trade key leaves the phone in any form but locked under the passkey, or the page it is opened on
  is deployed without a human's approval.
- Something that lets more happen goes without the owner's passkey, or the engine takes the
  frontend's word for it.
- A viewer or an agent can do more than its role; an endpoint does not name its roles.
- A state is derived instead of stored, or changed by anyone but its machine's owner.
- Package code reaches the network, a file or a process that is not its own, or runs before the
  owner approved that exact version.
- A strategy's page reaches the network or anything of the console, does more than ask, or is still
  there when a trade key is typed or opened.
- A strategy reads what its permissions do not name, or one that sees the account fills in a part of
  an outside address.
- A strategy, agent or page changes a limit, or a close trades more than the exchange's position.
- A failure of the frontend or Telegram blocks, repeats or breaks an order.
- An applied migration, `packages/kit/src/ui`, a lockfile or `routeTree.gen.ts` is edited by hand.
- A test is skipped, deleted or loosened, or asserts a mock's wiring instead of what an outsider
  observes.
- A comment or description says something the code beside it does not do.

Leave to CI what CI checks: formatting, lint, types, failing tests.
At most five nits, after the findings.
