# The console

TanStack Start built to static files, no server functions. The rules of its look are in `DESIGN.md`.

- Everything the maintainer is shown is Chinese, a template's title and description too. How a message
  is worded is in `apps/engine/CLAUDE.md`.
- How the app starts, moves between pages, opens a sheet or takes a new version is a machine too, never
  spread over `useState` flags, effects, refs or the browser's history. What is drawn follows its `state`.
- The controls are Liquid Glass, from the library liquid-glass, copied as it is into `src/glass`: use
  what it has first and never write a control it has. What it lacks is shadcn/ui's `base-vega` on Base UI.
- The look comes from theme variables only; page code holds no colour value.
- Compare every page side by side, in screenshots, with its reference, list the differences and fix them
  before calling it done.
- A strategy's page runs in a frame of another domain (`apps/page`) that reaches nothing and can only ask.
- The pages mark a strategy's reason for an order as not checked by the platform.
