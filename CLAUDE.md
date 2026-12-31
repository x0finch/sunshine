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

1. TypeScript only. Never modify a dependency.
2. Never read, print, enter or commit a key.
3. A human signs every trade. A signed request is sent once and never resent.
4. The platform holds no strategy logic and sets no risk limit.
5. Only the owner lets more happen. Only a human approves a release or lifts an emergency stop.
6. Never guess. Before code or a design, read the docs of the installed version, how good products
   do it and the best practice; name in the pull request what was read.
7. Never skip or loosen a test. Delete one only after showing that another fails for its rule.
8. Stop to ask only for what needs the owner's permission, costs money, cannot be undone, or may
   touch money, keys or roles in a way he did not decide. Whatever else is unsure: take the safest
   way and list the assumption in the pull request.
9. Never edit `CLAUDE.md`, `CODING.md`, `DESIGN.md`, `PAGES.md` or `REVIEW.md` without the owner's
   permission.

## Working

- Chinese to the maintainer, one thing per sentence. The repository is English.
- `bun install`, `bunx vp check`, `bun run --filter @sunshine/<app> test`.
- What the owner decided is carried out as he decided it. Never decide for him, and never put
  another way in the place of the one he chose; a concern is said once, and then his way is done.
- The plan the owner agreed to is followed: nothing more, nothing less. An error or a timeout is
  worked through; only another way than the agreed one is asked about.
- What was asked is finished in one go, with every step it needs, without asking "shall I go on?".
  Say "done" only when all of it is done and CI is green; until then name what is left and do it.
- None of those five files ever exceeds 50 lines.
