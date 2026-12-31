# Pages

How each part of the console behaves. What holds for all of them is in `DESIGN.md`.

## Getting about

- **The bar** goes to four places, each with its word, and does nothing else; a desk has the same. A
  place is found as it was left; pressed again it goes to its start. Adding is a round button beside
  it (`Beside`). Content runs under what floats and fades out beneath it.
- **Opened by its icon** the app leads to the approvals when something waits, else to the overview;
  a message leads to its page (`appStart`). Until that is known, the bar and gray rows stand there.
- **Moving** (`pageMove`): a page under another comes from the right and leaves to it; a place just
  stands there, and so does all for who asked for less movement. Back leads to where one came from.
  What a list said of a thing stands on its page before the rest is read.
- **A new version of the app** comes with the next page, never under a reader (`newVersion`).
- **On the home screen** the page keeps its size; in a browser it can be made larger. Titles and
  what is pressed cannot be selected, what one may want to copy can.

## Parts

- **A sheet** (`Sheet`) is glass from below, pulled down to close, as high as what it holds.
  Signing, keys, versions and logs come up in it. A page that shows one or leaves it out wraps it in
  `Sheets`.
- **A slide** (`SlideToSign`) signs an order or puts a version on, nothing else. It is decided at
  the end of the track, the passkey asked once the finger is off; a tap on the thumb gives a button.
- **A list** has rows of two lines: what it is, then whose and where it stands, the time at the
  right. What is over is dim; the unread is bold, above "以下已读". Only the platform's own things have
  a sign. A kind is a word before the title (`Tag`). A filtered list's title says the filter, a list
  of all says each row's state.
- **A thing's page** (`Thing`): number, title, which moves to the top as one reads on, chips, words,
  facts, then 动态, the last first.
- **Controls**: one of several is `Pick`, two or three parts are `GlassTabs`, on or off is `Switch`
  at the right, which moves back when it failed. Menus open at `quick`. A field has no frame.
- **What is wrong with the whole** stands where the main action would (`State`), as a button that
  names what to do (`Act whole`) where the owner can put it right.

## Single pages

- **A strategy**: state, funds, its own page, orders, settings last; a setting asks for its
  signature at once. When it last worked is among its chips, a warning after a day.
- **Its own page** (`OwnPage`): HTML in a frame that reaches nothing, in our theme, as high as what
  it holds, ECharts loaded, "not checked by the platform" beneath. It asks in our dialog; its
  buttons are in the menu too.
- **A draft**: two tabs, page and files, and a menu for the preview's data. It is called 第 11 版 第 2
  稿. The owner approves the one he looks at; those before it are forgotten. A newer one is said
  once, in a line (`newerDraft`), never while he signs. 动态 lists the drafts that wait.
- **Funds**: the chart is title and tooltip: today's figures at rest, that day's when pointed at.
  Coins are never added up; lavender, teal, rose. No axes; the picker of days at the lower right.
  For the first week it goes by the hour without the picker; the first hour has no chart.
- **Code** is in the light editor (`parts/code.tsx`), opened at the first change.
