# Design

For every page of the console. What is pressed is Liquid Glass, what is read is as in Linear's
phone app: text on one ground, bright where something waits, dim where it is done. A desk shows the same pages, in a
column in the middle.

## Pages

- **No bars, no lines.** Content runs under everything; what floats over it is glass and fades it
  out beneath. A page has one hairline at most, above 动态. No card around what alignment already
  holds together. Space parts one thing from the next.
- **The bar at the bottom goes places and does nothing else**: four of them, each with its word, as
  Apple asks of a tab bar (https://developer.apple.com/design/human-interface-guidelines/tab-bars).
  A desk has the same bar. Each place is found as it was left, and pressed again it goes to its
  start.
- **Opened by its icon** the app leads to the approvals when something waits for a hand, and to the
  overview when nothing does; a message leads to its own page (`appStart`). Until that is known the
  bar and gray rows stand there, never an empty screen or a page that is then taken away.
- **Moving** (`pageMove`): a page under another comes in from the right and leaves to the right; a
  place just stands there, and so does everything for who asked for less movement. Back leads to
  the page one came from. What a list said of a thing stands on its page before the rest is read.
- **A new version** comes with the next page, never under who is reading this one (`newVersion`).
- **On the home screen** the page keeps its size; in a browser it can be made larger. Titles and
  what is pressed cannot be selected, what one may want to copy can.
- **One main action a page**, floating above the bar. Everything else, the dangerous included, is
  in the round "…" at the top right, which only stands where it holds something.
- **A question** with a yes and a no is the library's dialog in the middle (`useAsk`). Going back
  puts it away and stays on the page, as with a sheet.
- **A sheet** (`Sheet`) shows more of the page or takes something down: glass from the
  lower edge, pulled down to close, and going back closes it and stays on the page. Signing, keys, versions and logs come up in it. A page that shows
  one or leaves it out wraps it in `Sheets`, so that it goes down before it is gone. It grows and
  shrinks by itself to what it holds: nothing keeps room in it for what is still to come.
- **Signing an order, and putting a version on,** is the library's slide to the end (`SlideToSign`).
  It is decided at the end of the track, and the passkey is asked for once the finger has left it: a
  browser gives none before. Apple wants no gesture to be the only way, so a tap on the thumb puts a
  button in its place. Nothing else is slid.
- **A draft's page** is looked at as its page would stand, or as its files: two tabs, and a menu for
  what the preview is drawn from, what the strategy has now or a state its author made up. It says
  nothing the title says already. The owner reads one number, the version's: a draft is called by the
  version it would be and which draft of that (第 11 版 第 2 稿), and the one he approves is that
  version (第 11 版); those handed in before it are forgotten. The owner approves the one he
  looks at: a newer one never takes its place by itself. He is asked once, never while he signs, and
  a line across the page stays under the way back, before the title (`newerDraft`). 动态 lists the drafts that wait, each with its author's line.
- **Adding** is a round button level with the bar and apart from it (`Beside`).
- **What is wrong with the whole**, such as an emergency stop, stands where the main action would
  (`State`), and nothing is said at the top. Where the owner can put it right, it is a button that
  names what to do (`Act whole`), not a sentence about what is missing.
- **A list** is rows of two lines: what it is, and beneath that whose it is and where it stands, the
  time at the right end. What is over is dim. No row has a letter for a face; only things of the
  platform itself (settings, users, keys) have a sign.
- **What kind of thing it is** is a word before its title (`Tag`), the same in every list and on its
  own page. What was not read is bold and stands above the line "以下已读".
- **The title of a filtered list** says the filter, and a list of all says each row's state.
- **A thing's own page** (`Thing`): its number, its title, which moves into the top as one reads
  on, a panel of chips for its state and what it belongs to, the words, facts as name and value,
  and 动态 for what happened to it, the last first.
- **Funds**: a chart is its own title and its own tooltip. At rest the figures over it are today's;
  pointed at, they and the title are that day's. Coins are never added up or converted: each has its
  colour and its own height. A figure of a strategy's own is drawn the same way: no axes, no lines
  across, the picker of days lying in the lower right corner. While nothing in it is a week old it
  goes by the hour, without the picker; the first hour has figures but no chart.
- **A strategy's page** goes from what is so to what is set: its state, its funds, its own page, its
  orders, and last the settings, which are changed rarely. When it last worked is always
  said among its chips, dim, and as a warning once that is more than a day ago.
- **Its own page** (`OwnPage`) is HTML of its own in a frame that reaches nothing. It gets the theme's
  names, the plain look of text, tables and controls, and is as high as what it holds, so nothing in
  it scrolls by itself. Beneath it stands that the platform did not check it. What it asks for is asked
  in the console's own dialog, and each of its buttons is in the menu as well.
- **On or off** is the library's `Switch` at the right, and it stands where the thing itself does: what failed to
  change moves back.
- **A field** has no frame, focused or wrong. A button is one piece: the library's that sets its sign
  apart (`GlassActionButton`) is not used.
- **One of several** is always `Pick`: the present value at the right in glass, and the list
  comes out of it. Lists and menus open at the library's `quick` tempo. Two or three parts of a page are `GlassTabs`. A strategy's setting asks for its signature at once, on what it was and will be.

## Words

- No slogans, subtitles or explaining the interface, in a dialog no more than on a page. A dialog is
  its question and its buttons; a consequence nobody would guess goes into the question. When a page
  seems to need an explanation, change the page.
- Nothing is said twice on a page.
- No separator glyphs between the parts of a line (`·`, `|`, `/`): space parts them, and a sentence
  has its own punctuation.
- Words are Chinese and short. The person is `你`, the role is `管理员`; no other word for either.
- **State** is a mark that fills as the thing moves on (`packages/kit/src/mark.tsx`) and the
  machine's own label, never words of the page's own.

## Look

- **Colour** is written in `packages/kit/src/theme.css` and nowhere else: dark and light, and the
  phone's choice until one is made. A page uses the names (`text-dim`, `text-gain`), never a value.
  Three brightnesses of text do what lines and weights would. Colour is for the main action, what is
  new, whose it is, gain and loss, and a warning. The first coin and
  every other chart are lavender; the second and third coin a soft teal and a soft rose.
- **Glass** is for what is pressed and what opens over the page, never for what is read: no list, no
  figures and no code lie on it. It looks as the library has it. Only a sheet is made denser
  (`Pane`), since it is read over a page of words.
- **Liquid Glass comes first, always.** Before anything that is pressed, chosen, slid, typed into or
  opened is drawn, look for it in the library, and use what is there: tabs, lists, menus, buttons,
  fields, dialogs, messages, the slide. This holds for a mock-up as for a page: it is made of the
  same components, never of look-alikes. One of our own is written only where the library has none.
- **Components** come from liquid-glass (https://github.com/bilalgursen/liquid-glass), copied into
  `src/glass` as they are and never changed there; its newer files replace them whole. A control it has
  is never written here, also one no page uses yet, such as its `Checkbox`: copy its file.
  `parts/controls.tsx` gives them the theme's colours and says what is the same everywhere. What it does not have, the sheet from below, is shadcn/ui's
  `base-vega` on Base UI in `packages/kit/src/ui`. Icons are Lucide. A strategy's own page finds ECharts loaded; the console draws its few lines itself.
- **Radius**: fully round wherever the shape allows; else from `--radius`.
- **Sizes**: a page's title 24px, a thing's 23px, rows 15px over 13px and 68px high, labels 13px.
  Text starts 20px from the edge, panels 12px. Nothing to press is under 36px, nothing that
  matters under 44px. At most 672px wide on a desk.
- Code is shown in the light editor (`parts/code.tsx`), opened at the first change.

## Interaction

- **Actions** all go through `useAsk`, one dialog that follows `confirmDialog`. A fingerprint icon
  stands on what needs the passkey and on nothing else. Stopping asks once, without the passkey: a round
  button's menu lies over it, and a second tap must not stop the engine.
- **What went wrong** is red. What one field is to blame for stands under that field, until it is
  changed. The rest is a toast that says which step failed and what helps, and what was typed stays. Only what must not go away by itself, as
  whether an order was sent, stays in the sheet (`Why`).

## Done means seen

Look at the page itself, at 390×844 and 1440×900 and in both looks, beside the one it follows:
alignment, wrapping, whitespace, overlap. The drills write the pictures (`SHOTS`).
