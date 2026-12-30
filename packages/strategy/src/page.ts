// What a strategy's own page may hold. It is a check against carelessness: what keeps a page from
// doing harm is the sandbox it runs in (apps/page), and what it may not do there it could not do anyway.
// The free plan gives a request 10 ms, and twice this came to all of them.
export const MAX_PAGE_BYTES = 256 * 1024;

// The names of CSS, less those that say "as around it".
const NAMED =
  "aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|dark[a-z]+|deeppink|deepskyblue|dimgr[ae]y|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gr[ae]y|green|greenyellow|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|light[a-z]+|lime|limegreen|linen|magenta|maroon|medium[a-z]+|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|pale[a-z]+|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategr[ae]y|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen";
const COLOURS = [
  /(?<![\w&])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![\w-])/gi,
  /\b(?:rgba?|hsla?|hwb|oklab|oklch)\(\s*[\d.]/gi,
  new RegExp(
    `\\b(?:color|background|fill|stroke|border(?:-\\w+)*|outline|shadow)(?:-?color)?["']?\\s*[:=]\\s*["'\`]?(?:[\\d.]+px\\s+\\w+\\s+)?(?:${NAMED})(?![\\w(-])`,
    "gi",
  ),
];
const RULES: [RegExp[], string][] = [
  [COLOURS, "a colour of its own; use the theme's, such as var(--gain)"],
  [
    [/\b(?:https?|wss?):\/\/(?!www\.w3\.org\/)/gi, /(?:\b(?:src|href)\s*=|url\()\s*["']?\/\//gi],
    "an outside address; the page has no network, so bring what it needs in the file",
  ],
  [
    [/<script[^>]{0,2000}\ssrc\s*=/gi],
    "a script from elsewhere; write it in the page. ECharts is there as `echarts`",
  ],
  [
    [/<[a-z][^>]{0,2000}\son[a-z]+\s*=\s*["']/gi, /["'=]\s*javascript:/gi],
    "code in an attribute, which the sandbox never runs; use addEventListener in a script",
  ],
  [[/<(?:iframe|object|embed|base|frame)\b/gi], "an element the sandbox does not allow"],
];

/** Everything wrong with it, each with its line. */
export function webPageProblems(html: string): string[] {
  // A picture or a font packed into the page is data, and long.
  const read = html.replace(/data:[\w/+.;-]{1,100},[\w+/=%.-]*/g, "");
  const found = new Map<string, number>();
  for (const [shapes, says] of RULES)
    for (const shape of shapes)
      for (const m of read.matchAll(shape)) {
        found.set(`page.html line ${read.slice(0, m.index).split("\n").length}: ${says}`, m.index);
        if (found.size >= 50) return [...found.keys(), "page.html: and more"];
      }
  return [...found].sort(([, a], [, b]) => a - b).map(([says]) => says);
}
