# Design

For every page in `apps/console` and `apps/sign`. The manner is Linear's: dense, quiet, one
accent. The rules of v2 stand, except where this page says otherwise.

## Layout and words

- No box inside a box, no card around what alignment already holds together, one hairline at most.
- No slogans, subtitles, secondary labels or explaining the interface. A page says what is, a
  dialog says what will happen. When a page seems to need an explanation, change the page.
- No separator glyphs between the parts of a line (`·`, `|`, `/`): space parts them, and a sentence
  has its own punctuation. A unit goes in brackets: `总权益（BTC）`.
- Words are Chinese and short. The person is `你`, the role is `管理员`; no other word for either.
- **State** is a mark that fills as the thing moves on (`packages/kit/src/mark.tsx`) and the
  machine's own label, never words of the page's own.
- Code is shown in the light editor (`parts/code.tsx`): files on the left, changes in place, opened
  at the first change.

## Look

- **Components**: shadcn/ui's `base-vega` on Base UI, in `packages/kit/src/ui`, kept as they come.
  Icons are Lucide. Charts are ECharts, coloured from the theme.
- **Colour** is written in `packages/kit/src/theme.css` and nowhere else: three looks, graphite by
  default. A page uses the names (`text-muted-foreground`, `text-gain`), never a value. Nine
  tenths of a page are neutral; colour is for the main action, gain and loss, and a warning.
- **Radius**: fully round wherever the shape allows. Buttons, one-line inputs, selects, tabs, badges
  and the chosen item of a list are pills. What cannot be one (dialogs, menus, cards, code) takes
  its radius from `--radius`. Both are set in the kit (`theme.css`, `round.css`), not on a page.
- **Sizes**: sidebar 244px and dimmer than the content, main panel inset by 8px, header and
  toolbar 40px (44px on a phone), list rows 44px, group headings 40px, detail panel 320px. Every
  space is a multiple of 4px, or of 2px inside a control.
- **Type**: Inter, 14px; meta and section titles 12px and muted; a page's title 20 to 24px. Code,
  keys and fingerprints are monospaced.

## Interaction

- **Actions** all go through `useAsk`, one dialog that follows `confirm_dialog`. A fingerprint
  icon stands on what needs the passkey and on nothing else. On a phone the actions of a page sit
  in a bar above the tabs.
- What is done rarely stays out of sight until the pointer or the focus is on its row (`seldom`),
  and is always there for a finger.

## Done means seen

Look at the page itself, at 1440×900 and 390×844 and in every look, beside the one it follows:
alignment, wrapping, whitespace, overlap. The drills write the pictures (`SHOTS`).
