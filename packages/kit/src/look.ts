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
};

export function applyLook(look: Look): void {
  try {
    localStorage.setItem("look", look);
  } catch {
    // A private window keeps nothing; the look still applies to this visit.
  }
  draw(lookNow(look));
}
/** Draws the saved look, and again whenever the system changes under who follows it. */
export function followLook(): void {
  draw(lookNow());
  bright().addEventListener("change", () => draw(lookNow()));
}
