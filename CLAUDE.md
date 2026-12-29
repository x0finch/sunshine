# Sunshine

A light trading platform in TypeScript. Strategies extend it as packages an agent submits over MCP; the
owner signs every trade on his phone and the engine sends it. The plan is in issue #108. Every rule here
is the owner's decision. What holds for one part only is in that part's own `CLAUDE.md`: read it first.

## Hard rules (override everything else)

1. **TypeScript only.** A dependency is installed at the version in `bun.lock`; its source is never modified.
2. **Never touch secrets.** Never read, print, enter, replace or commit a key. A trade key opens only on
   the owner's phone. The engine holds read-only keys and refuses any that may withdraw.
3. **A human signs every trade,** with no exception and no setting. A strategy only proposes. A signed
   request is sent once: with no answer the engine looks the order up and never resends.
4. **Risk is the strategy's and the owner's.** The platform sets no limit, holds no strategy logic and
   converts no amount. A close never trades more than the position the exchange holds.
5. **The owner controls what runs.** What lets more happen needs his passkey; what only stops something
   never does. Package code runs only in the exact version he approved. Only a human approves a release
   or lifts an emergency stop.
6. **Follow the docs of the installed version, not memory.** The installed `.d.ts` files are the truth.
7. **No merge with failing tests.** Never skip, delete or loosen a test or a drill.
8. **Stop and ask when unsure.** List every assumption in the pull request.
9. **No hard-coded contract numbers.** They come from the exchange's instrument definition.

## Design: hold every change against these four, before it is written and when it is done

- **Low coupling.** A part knows what its neighbour offers, never who is behind it. `shared` depends on
  nothing, `capabilities` on it, `strategy` on both. The platform imports the two lists (`CAPABILITIES`,
  `SIGNERS`) and names no exchange and no strategy. A changed state is said once, on the bus, and
  `listeners.ts` alone says who hears of it.
- **High cohesion.** One subject, one folder, all of it, and nobody does another's work. Code says what
  it can, a comment only the reason, a rule stands beside what it rules. No `docs/`; history is the PR's.
- **High reuse.** What is the same for all is written once. A second exchange, capability or strategy is
  an entry added, never a branch. Before building, check Bun and the web platform, then a mature
  library, and say in the pull request what did not fit. No "best practice" without a source.
- **Robustness.** What comes from outside is read against a schema where it comes in and refused there,
  in words its reader understands. Anything that changes over time is a machine in `contracts/machines/`:
  one owner, one stored `state`, stored with its log before its effect. Restarts, timeouts and lost
  answers are events. A part that fails takes only itself down, and stopping always works. What the
  engine can no longer use it takes off at its start and tells the owner. What two lists must agree on
  the compiler holds.
- **Tests** assert what an outsider sees. Fakes stand in only for the exchange, the network and the
  clock, and are handed in from outside: production code has no switch for them.

## Words, code, commands, Git

- Chinese to the maintainer and in all he is shown: one thing per sentence, no middle dot. Else English.
- Names are camelCase, stored and sent too. A machine's events are capitals. A name others decided stays.
- One step to a line: what an `await` gives goes into a named variable first, never into an expression.
- `bun install`, `bunx vp check` (format, lint, types), `bun run --filter @sunshine/<app> test`.
- Branch from `v3`; never push to `main`. Small conventional commits, each passing tests, lint and types.
