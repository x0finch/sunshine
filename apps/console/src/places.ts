/** The four places of the bar, and the pages before one is let in. */
export const PLACES = ["/orders", "/", "/notices", "/settings"] as const;
export type Place = (typeof PLACES)[number];
export const isPlace = (path: string): path is Place =>
  (PLACES as readonly string[]).includes(path);
export const DOORS = ["/login", "/setup", "/invite"];
