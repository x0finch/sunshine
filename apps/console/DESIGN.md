# Design

For every page in `apps/console` and `apps/sign`. The manner is Linear's: dense, quiet, one accent.

- **Components**: shadcn/ui's `base-vega` on Base UI, in `packages/kit/src/ui`, kept as they come.
  Icons are Lucide. Charts are ECharts, coloured from the theme.
- **Colour** is written in `packages/kit/src/theme.css` and nowhere else: three looks, graphite by
  default. A page uses the names (`text-muted-foreground`, `text-gain`), never a value.
- **Sizes**: sidebar 244px and dimmer than the content, main panel inset by 8px, header and
  toolbar 40px (44px on a phone), list rows 44px, group headings 40px, detail panel 320px.
- **Type**: Inter, 14px; meta and section titles 12px and muted; a page's title 20 to 24px.
- **State** is a mark that fills as the thing moves on (`packages/kit/src/mark.tsx`) and the
  machine's own label. Never a state in words of the page's own.
- **Actions**: all go through `useAsk`, one dialog that follows `confirm_dialog`. A fingerprint
  icon stands on what needs the passkey and on nothing else. On a phone the actions of a page sit
  in a bar above the tabs.
- **Words** are Chinese, short, and say what happens. No slogans and no explaining the interface.
- **Done** means seen: compare the page side by side, in screenshots at 1440×900 and 390×844 and
  in every look, with the one it follows. The drills write them (`SHOTS`).
