// What the owner is told, whichever way it goes.
import type { Message } from "@sunshine/shared/records";

/** How a message is stored. */
export interface Said {
  text: string;
  message: string | null;
}
/** From before messages had parts, one is a text with an address at its end. */
export function messageOf({ text, message }: Said): Message {
  if (message !== null) return JSON.parse(message) as Message;
  const [, what = text, path] = /^(.*?)\s*https?:\/\/[^/\s]+(\/\S*)$/s.exec(text) ?? [];
  const open = path === undefined ? null : { label: "去看", path };
  return { tone: "note", what, of: "", lines: [], quote: null, open };
}

/** Who and what became of it, in one line. */
export const titleOf = (m: Message, count: number): string =>
  [m.of, m.what].filter(Boolean).join(" ") + (count > 1 ? `（${count} 次）` : "");
/** What nobody has to act on comes without a sound. */
export const isQuiet = (m: Message): boolean => m.tone === "good" || m.tone === "note";
