# Sunshine

A light trading platform in TypeScript. Agents submit strategies as packages; the owner signs every
trade on his phone and the engine sends it.

## Design

Hold every change against these four, before it is written and again when it is done.

- **Low coupling.** A part knows what its neighbour offers, never who is behind it. Dependencies point
  one way. The platform names no exchange and no strategy.
- **High cohesion.** One subject, one place, all of it. Nobody does another's work for it.
- **High reuse.** What is the same for all is written once. A new exchange, capability or strategy is
  an entry added, never a branch. Before building, look for what already exists.
- **Robustness.** What comes from outside is checked where it comes in. Every state is explicit, and
  stored before its effect. A restart, a timeout and a lost answer are expected. A part that fails
  takes only itself down, and stopping always works. Nothing is left looking as if it worked.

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
- Branch from `v3`. Never push to `main`. Each commit passes tests, lint and types.
