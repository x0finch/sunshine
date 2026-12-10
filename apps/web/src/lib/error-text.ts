import { MARKER, PAGE_TEXT } from "./database-trouble.ts";

/** What a failed action shows: the error's own words, or one line when it has none. */
export function errorText(e: unknown): string {
  // The browser's own wording for a dismissed or timed-out passkey prompt is English.
  if (e instanceof Error && e.name === "NotAllowedError") return "通行密钥验证已取消或超时";
  if (e instanceof Error && e.message === MARKER.quota) return PAGE_TEXT.quota;
  if (e instanceof Error && e.message === MARKER.unreachable) return PAGE_TEXT.unreachable;
  return e instanceof Error && e.message !== "" ? e.message : "操作失败";
}
