import { NoPrf, NotSeen } from "@sunshine/signing/vault";
import { ApiError } from "@/api";

/** Why nothing was signed, as a title and what helps. Seen or not is told apart: who was seen need
 * not try their face again. `so` is what did not happen. */
export function whyUnsigned(e: unknown, so: string, again = "可以再试一次"): [string, string] {
  if (e instanceof ApiError) return [e.message, so];
  if (e instanceof NotSeen) return [`刷脸没有完成，${so}`, again];
  return [
    `交易密钥打不开，${so}`,
    e instanceof NoPrf
      ? "请用 iOS 18.4 以上，或添加密钥时用的那台手机"
      : "再试一次，还不行就到密钥页重新添加",
  ];
}
