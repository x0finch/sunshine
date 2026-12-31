# Design

For every page of the console; what one page alone needs is in `PAGES.md`. What is pressed is Liquid
Glass, what is read is as in Linear's phone app: text on one ground, bright where something waits.

## Liquid Glass first

- Look in the library (https://github.com/bilalgursen/liquid-glass, `src/glass`) before drawing
  anything pressed, chosen, slid, typed into or opened, in a mock-up too. A control it has is copied
  from it, never written here or imitated. One of our own only where it has none.
- Glass is for what is pressed and what opens over the page, never for a list, figures or code. It
  looks as the library has it; only a sheet is denser (`Pane`).
- `parts/controls.tsx` gives the components our colours. The sheet from below is shadcn/ui's
  `base-vega` (`packages/kit/src/ui`). Icons are Lucide. `GlassActionButton` is not used.

## Words

- Chinese and short. The person is `你`, the role `管理员`. No slogans, subtitles or explanations: when
  a page seems to need one, change the page. Nothing is said twice on a page.
- A dialog is its question and its buttons; a consequence nobody would guess goes into the question.
- No separator glyphs (`·`, `|`, `/`): space parts the parts of a line.
- A state is its mark (`packages/kit/src/mark.tsx`) and the machine's own label, no other words.

## Look

- No bars, no lines, no card around what alignment holds together; one hairline at most, above 动态.
- Colours are written in `packages/kit/src/theme.css` only, dark and light, the phone's choice until
  one is made; a page uses their names. Three brightnesses of text do what lines and weights would.
  Colour is for the main action, what is new, whose it is, gain and loss, and a warning.
- Radius: fully round where the shape allows, else from `--radius`. A page's title is 24px, a
  thing's 23px, rows 15px over 13px and 68px high, labels 13px. Text starts 20px from the edge,
  panels 12px. Nothing pressed is under 36px, nothing that matters under 44px. At most 672px wide on
  a desk.

## Interaction

- One main action a page, floating above the bar. The rest, the dangerous included, is in the "…" at
  the top right, which stands only where it holds something.
- Every action asks through `useAsk`, a dialog in the middle. A fingerprint stands on what needs the
  passkey, on nothing else. Stopping asks once, without the passkey. Going back closes a dialog or a
  sheet and stays on the page.
- What went wrong is red: under its field until that is changed, else a toast that says which step
  failed and what helps. What was typed stays. What must not go away by itself stays in the sheet
  (`Why`).

## Done means seen

Look at the page at 390×844 and 1440×900, in both looks, beside the one it follows: alignment,
wrapping, whitespace, overlap. The drills write the pictures (`SHOTS`).
