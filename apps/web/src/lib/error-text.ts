/**
 * Why an action or a page failed, as the page says it. The console's own reasons are Chinese
 * and shown as they are; one from the browser or a library is English, so it goes to the
 * browser's log and the page says only that the action failed.
 */
export function errorText(e: unknown): string {
  // The browser's own wording for a dismissed or timed-out passkey prompt is English.
  if (e instanceof Error && e.name === "NotAllowedError") return "通行密钥验证已取消或超时";
  if (e instanceof Error && /\p{Script=Han}/u.test(e.message)) return e.message;
  if (e instanceof Error && e.message !== "") console.error(e);
  return "操作失败";
}
