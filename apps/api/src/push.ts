import { fromBase64Url } from "@sunshine/shared/bytes";
import { z } from "zod";
import { Refusal, type Env } from "./env.ts";

const Push = z.strictObject({
  endpoint: z.string().max(1000),
  authorization: z.string().startsWith("vapid ").max(2000),
  // What a push service has to take at least: https://www.rfc-editor.org/rfc/rfc8030#section-7.2
  body: z.base64url().max(5462),
});

/**
 * A trial: whether a notification on an iPhone opens the console on the home screen. The phone makes
 * the key, signs and encrypts, and nothing is kept; only the push service lets no page call it.
 */
export async function push(env: Env, given: unknown): Promise<void> {
  const p = Push.safeParse(given);
  if (!p.success) throw new Refusal(400, "看不懂这条推送");
  const { endpoint, authorization, body } = p.data;
  // Never to an address the caller chooses: only ever to Apple.
  if (!URL.canParse(endpoint) || new URL(endpoint).origin !== env.PUSH_URL)
    throw new Refusal(400, "只能推送到 iPhone");
  const r = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization,
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "600",
      urgency: "high",
    },
    body: fromBase64Url(body),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new Refusal(409, "苹果没有回复");
  });
  const said = (await r.text().catch(() => "")).slice(0, 200);
  if (!r.ok) throw new Refusal(409, `苹果没有收下（${r.status}）${said}`);
}
