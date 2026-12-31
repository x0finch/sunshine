// What the console and the shell say to each other. A strategy's page can say anything it likes in the
// shell's place, so the console takes nothing here for more than a request.

/** From the console. */
export interface ToShell {
  /** The strategy's page, once. */
  page?: string;
  state?: Record<string, unknown>;
  /** The theme's variables, and which look they are of. */
  look?: { dark: boolean; colours: Record<string, string> };
  points?: { ask: number; points: { at: string; value: unknown }[] };
  ping?: number;
}
/** To the console. */
export type FromShell =
  | { says: "ready" }
  | { says: "refused" }
  | { says: "pong"; ping: number }
  | { says: "height"; height: number }
  | { says: "history"; ask: number; field: string; days: number }
  | { says: "dispatch"; name: string; input: Record<string, string | number> };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** Null for what is none of these: it is dropped. */
export function heard(data: unknown): FromShell | null {
  if (!isObject(data)) return null;
  const { says, ask, field, days, name, input = {}, height, ping } = data;
  if (says === "ready" || says === "refused") return { says };
  if (says === "pong" && typeof ping === "number") return { says, ping };
  if (says === "height" && typeof height === "number" && Number.isFinite(height))
    return { says, height: Math.min(20_000, Math.max(0, Math.ceil(height))) };
  if (says === "history" && typeof ask === "number" && typeof field === "string")
    return { says, ask, field, days: Math.min(90, Math.max(1, Math.round(Number(days)) || 30)) };
  if (says === "dispatch" && typeof name === "string" && isObject(input)) {
    const given = Object.entries(input);
    const fits = ([, v]: [string, unknown]): boolean =>
      (typeof v === "string" && v.length <= 200) || (typeof v === "number" && Number.isFinite(v));
    if (name.length <= 40 && given.length <= 20 && given.every(fits))
      return { says, name, input: input as Record<string, string | number> };
  }
  return null;
}
