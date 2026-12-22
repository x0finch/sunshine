export const LOOKS = [
  ["graphite", "石墨"],
  ["midnight", "午夜"],
  ["light", "浅色"],
] as const;
export type Look = (typeof LOOKS)[number][0];

export function savedLook(): Look {
  try {
    const saved = localStorage.getItem("look");
    return LOOKS.some(([k]) => k === saved) ? (saved as Look) : "graphite";
  } catch {
    return "graphite";
  }
}

export function applyLook(look: Look): void {
  const html = document.documentElement;
  html.dataset.look = look;
  html.classList.toggle("dark", look !== "light");
  try {
    localStorage.setItem("look", look);
  } catch {
    // A private window keeps nothing; the look still applies to this visit.
  }
}
