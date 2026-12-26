export const LOOKS = [
  ["system", "跟随系统"],
  ["dark", "深色"],
  ["light", "浅色"],
] as const;
export type Look = (typeof LOOKS)[number][0];

// Asked for when it is used: the console's shell is built where there is no window.
const bright = () => matchMedia("(prefers-color-scheme: light)");

export function savedLook(): Look {
  try {
    const saved = localStorage.getItem("look");
    return LOOKS.find(([k]) => k === saved)?.[0] ?? "dark";
  } catch {
    return "dark";
  }
}

/** The look to draw: what the system says counts only for who follows it. */
export const lookNow = (look: Look = savedLook()): "dark" | "light" =>
  look === "system" ? (bright().matches ? "light" : "dark") : look;

const draw = (look: "dark" | "light") => {
  document.documentElement.dataset.look = look;
  document.documentElement.classList.toggle("dark", look === "dark");
  // The phone's own bar over the page takes the page's ground.
  const bar =
    document.querySelector('meta[name="theme-color"]') ??
    document.head.appendChild(
      Object.assign(document.createElement("meta"), { name: "theme-color" }),
    );
  const ground = getComputedStyle(document.documentElement).getPropertyValue("--background");
  bar.setAttribute("content", ground.trim());
};
/** The image an iPhone shows as the app starts is chosen by the phone's look when it is put on the
 * home screen. Who chose a look for the app gets that one. */
const launchIn = (look: Look) => {
  for (const l of document.querySelectorAll<HTMLLinkElement>("[rel=apple-touch-startup-image]")) {
    const own = l.media.includes("light") ? "light" : "dark";
    l.href = l.href.replace(/(light|dark)(?=\.png$)/, look === "system" ? own : look);
  }
};

/** `draw(lookNow())` for the page's head, where it runs before the first paint and before any
 * module is there. Written out as text, and not taken from a function: the page as it is built
 * and the app that takes it over must hold the very same characters. */
export const FIRST_LOOK =
  "(function(){var l=null;try{l=localStorage.getItem('look')}catch(e){}" +
  "var b=l==='light'||(l==='system'&&matchMedia('(prefers-color-scheme: light)').matches);" +
  "var d=document.documentElement;d.dataset.look=b?'light':'dark';d.classList.toggle('dark',!b)})()";

export function applyLook(look: Look): void {
  try {
    localStorage.setItem("look", look);
  } catch {
    // A private window keeps nothing; the look still applies to this visit.
  }
  draw(lookNow(look));
  launchIn(look);
}
/** Tells of every change of the look drawn, for `useSyncExternalStore`. */
export function watchLook(changed: () => void): () => void {
  const watch = new MutationObserver(changed);
  watch.observe(document.documentElement, { attributeFilter: ["data-look"] });
  return () => watch.disconnect();
}
export const drawnLook = (): "dark" | "light" =>
  document.documentElement.dataset.look === "light" ? "light" : "dark";

/** Draws the saved look, and again whenever the system changes under who follows it. */
export function followLook(): void {
  draw(lookNow());
  launchIn(savedLook());
  bright().addEventListener("change", () => draw(lookNow()));
}
