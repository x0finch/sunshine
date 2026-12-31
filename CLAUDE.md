# Sunshine

A trading platform in TypeScript: agents submit strategies as packages, the owner signs every trade
on his phone, the engine sends it.

## Design

Hold every change against these five, before it is written and again when it is done.

- **Low coupling.** Depend on interfaces, never internals. Dependencies are few, one-way and acyclic.
  No shared mutable state.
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
6. Follow the docs of the installed version, not memory.
7. Never skip, delete or loosen a test.
8. Stop and ask when unsure. List every assumption in the pull request.
9. Never edit this file without the owner's permission.

## Working

- Chinese to the maintainer, one thing per sentence. The repository is English.
- Names are camelCase. Use explaining variables: one step to a line, no `await` inside an expression.
- `bun install`, `bunx vp check`, `bun run --filter @sunshine/<app> test`.
- What the owner decided is carried out as he decided it. Never decide for him, and never put
  another way in the place of the one he chose; a concern is said once, and then his way is done.
- Finish what was asked before reporting it done. Say "done" only when all of it is done and CI
  is green; until then report progress and name what is left. Ask only what the owner alone decides.
- This file never exceeds 50 lines.
