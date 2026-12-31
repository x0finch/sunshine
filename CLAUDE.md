# Sunshine

A trading platform in TypeScript: agents submit strategies as packages, the owner signs every trade
on his phone, the engine sends it.

- Before code or a test: @CODING.md
- Before a page: `apps/console/DESIGN.md` and `apps/console/PAGES.md`.
- In a review: `REVIEW.md`.

## Design

Hold every change against these five, before it is written and again when it is done.

- **Low coupling.** Depend on interfaces, never internals. Dependencies are few, one-way and
  acyclic. No shared mutable state.
- **High cohesion.** One module, one responsibility. What changes together lives together.
- **High reuse.** Each piece of knowledge has one place. Extend by adding, not editing. Use what
  exists before building.
- **Robustness.** Validate at every boundary. Never fail silently. Contain a failure where it
  happened. Recover to a known state without doing anything twice.
- **Explicit state.** No implicit state machines.

## Hard rules

1. A human signs every trade. A signed request is sent once and never resent.
2. The platform holds no strategy logic and sets no risk limit.
3. Only the owner lets more happen. Only a human approves a release or lifts an emergency stop.
4. Never read, print, enter or commit a key.
5. Never edit `CLAUDE.md`, `CODING.md`, `DESIGN.md`, `PAGES.md` or `REVIEW.md` without the owner's
   permission. None of them exceeds 50 lines.

## Working

- Chinese to the maintainer, one thing per sentence. The repository is English.
- Never guess. Before code or a design, read the docs of the installed version, how good products do
  it and the best practice; name in the pull request what was read.
- What the owner decided is done as he decided it, nothing more and nothing less. A concern is said
  once, then his way is done. An error or a timeout is worked through; only another way than his is
  asked about.
- What was asked is finished in one go, with every step it needs, without asking "shall I go on?".
  Stop to ask only for what needs his permission, costs money, cannot be undone, or may touch money,
  keys or roles in a way he did not decide. Else take the safest way and list the assumption in the
  pull request.
- "Done" means all of it is done and CI is green. Say it with the proof for each thing asked, and
  name what was not verified.
- When questioned, look first and answer then. What proves right is kept, with the proof; never
  agree to please.
