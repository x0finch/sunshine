import { drawnLook, watchLook } from "@sunshine/kit/look";
import { useSyncExternalStore } from "react";
import { GlassLayer } from "@/glass/glass-layer";

/** A sheet over the page. Before the glass is drawn, and without WebGL, it is a frosted body. */
export const floats =
  "bg-glass/80 text-title outline-none backdrop-blur-md [--glass-tint:var(--glass)] focus-visible:ring-2 focus-visible:ring-ring";

/** The library's pane of a dialog, but denser: a sheet is read, and the page under it is words too. */
const PANE = {
  frame: true,
  borderColor: "#000000",
  borderAlpha: 0.08,
  frostMix: 0.89,
  saturation: 1.5,
  light: 0,
  cursorLight: false,
  shadow: 0,
  dispersion: 0,
  magnify: 0,
  dark: { borderColor: "#ffffff", borderAlpha: 0 },
} as const;
export const Pane = () => (
  <GlassLayer surface="liquid" tint={0.86} blur={18} swell={false} pull={false} optics={PANE} />
);

/** A colour of the theme by its value, for the controls that draw on a canvas and take no variable. */
export function useColour(name: string): string {
  useSyncExternalStore(watchLook, drawnLook);
  return getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
}
