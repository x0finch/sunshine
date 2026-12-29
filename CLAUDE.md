# Sunshine

A light trading platform in TypeScript. Agents submit strategies as packages; the owner signs every
trade on his phone and the engine sends it.

## Design

Hold every change against these four, before it is written and again when it is done.

- **Low coupling.** Coupling is how much one module depends on another. A module depends on another's
  interface, never on its internals. Keep dependencies few and one-way, with no cycles and no shared
  mutable state. Check: one module can be changed, tested or replaced without touching the others.
- **High cohesion.** Cohesion is how closely the things inside one module belong together. A module has
  one responsibility and one reason to change, and what changes together lives together. Check: what
  it does is said in one sentence without "and".
- **High reuse.** Every piece of knowledge has one authoritative place. A shared component knows
  nothing of its callers. Behaviour is extended by adding, not by editing what works. Before building,
  use what the platform or a mature library already has.
- **Robustness.** A robust system still works correctly on invalid input and under stress. Validate
  input at every boundary. Fail loudly and early, never silently. Contain a failure in the part where
  it happened. After a crash or a timeout, come back to a known state without doing anything twice.

Sources: coupling and cohesion, Stevens, Myers and Constantine, "Structured Design" (1974); interfaces,
Parnas (1972); one place, Hunt and Thomas, "The Pragmatic Programmer"; adding not editing, Meyer's
open-closed principle; robustness, the IEEE 610.12 glossary.

## Hard rules

1. TypeScript only. Never modify a dependency.
2. Never read, print, enter or commit a key.
3. A human signs every trade. A signed request is sent once and never resent.
4. The platform holds no strategy logic and sets no risk limit.
5. Only the owner lets more happen. Only a human approves a release or lifts an emergency stop.
6. Follow the docs of the installed version, not memory.
7. Never skip, delete or loosen a test.
8. Stop and ask when unsure. List every assumption in the pull request.

## Working

- Chinese to the maintainer, one thing per sentence. The repository is English.
- Names are camelCase. One step to a line.
- `bun install`, `bunx vp check`, `bun run --filter @sunshine/<app> test`.
- This file never exceeds 50 lines. To add a line, remove one.
- Branch from `v3`. Never push to `main`. Each commit passes tests, lint and types.
