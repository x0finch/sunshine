import { cn } from "@sunshine/kit/utils";
import { setGlassTempo } from "@/glass/engine";
import { GlassLayer } from "@/glass/glass-layer";

// Menus open and close at once rather than flow.
setGlassTempo("quick");

/** Glass as Linear has it: frosted, one thin bright edge, next to no bend. */
const OPTICS = {
  refraction: 0.25,
  saturation: 1.3,
  frostMix: 1,
  mirror: 0,
  light: 0.7,
  shadow: 0.5,
  borderWidth: 0.7,
  dark: { tint: 0.84, borderColor: "#ffffff", borderAlpha: 0.13, outlineAlpha: 0 },
};
/** What floats over the page. Before the glass is drawn, and without WebGL, it is a frosted body. */
export const floats =
  "border-0! bg-glass/90! text-title! [--glass-tint:var(--glass)] outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const round = cn(
  "inline-flex size-11 shrink-0 items-center justify-center rounded-full",
  floats,
);
export const Glass = () => <GlassLayer tint={0.84} blur={9} optics={OPTICS} />;
const CALM = {
  ...OPTICS,
  refraction: 0,
  light: 0,
  shadow: 0,
  dark: { ...OPTICS.dark, tint: 0.98, borderAlpha: 0.1 },
};
/** Under a drop that slides (`liquid/`): the drop answers the finger, the body holds still. */
export const Still = () => (
  <GlassLayer tint={0.84} blur={9} swell={false} pull={false} pressLight={false} optics={OPTICS} />
);
/** Under words to read: it holds still under a finger, and next to nothing shows through. */
export const Pane = () => (
  <GlassLayer tint={0.98} blur={24} swell={false} pull={false} pressLight={false} optics={CALM} />
);
