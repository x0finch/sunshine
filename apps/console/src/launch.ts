/** What an iPhone shows while the app starts: an image of exactly its own size, or white. Width and
 * height in points, and pixels to a point; `scripts/after-build.ts` makes them. A new size of phone
 * has none until it is added here. */
export const LAUNCH_SCREENS = [
  [375, 667, 2],
  [414, 736, 3],
  [375, 812, 3],
  [414, 896, 2],
  [414, 896, 3],
  [390, 844, 3],
  [428, 926, 3],
  [393, 852, 3],
  [430, 932, 3],
  [402, 874, 3],
  [420, 912, 3],
  [440, 956, 3],
] as const;
export const launchFile = (w: number, h: number, dpr: number, look: "light" | "dark"): string =>
  `/launch/${w * dpr}x${h * dpr}-${look}.png`;
