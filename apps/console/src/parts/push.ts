// A trial: whether a notification opens the console on the home screen. It goes to this phone at
// once, and nothing of it is kept.
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { toBase64Url } from "@sunshine/shared/bytes";
import { toast } from "sonner";
import { ApiError, post } from "@/api";

/** Not where the app opens by itself, so that one sees the notification led there. */
const LEADS_TO = "/notices";

// Without a service worker: https://webkit.org/blog/16535/meet-declarative-web-push/
declare global {
  interface Window {
    pushManager?: PushManager;
  }
}

async function send(manager: PushManager): Promise<void> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  // One made before belongs to a key that is gone.
  await (await manager.getSubscription())?.unsubscribe();
  const made = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  const { endpoint, keys } = made.toJSON() as { endpoint: string; keys: Record<string, string> };
  const { headers, body } = await buildPushPayload(
    {
      data: {
        web_push: 8030,
        notification: {
          title: "Sunshine 推送试验",
          body: "点这里，应该在主屏幕的 Sunshine 里打开“通知”页",
          navigate: location.origin + LEADS_TO,
          silent: false,
        },
      },
    },
    { endpoint, expirationTime: null, keys: { auth: keys.auth!, p256dh: keys.p256dh! } },
    { subject: location.origin, publicKey: toBase64Url(publicKey), privateKey: d },
  );
  await post("/api/push", {
    endpoint,
    authorization: headers.authorization,
    body: toBase64Url(body),
  });
}

export async function tryPush(): Promise<void> {
  const manager = window.pushManager;
  if (!manager)
    return void toast.error("这里收不了推送", {
      description: "从 iPhone 主屏幕打开 Sunshine 再试，系统要 iOS 18.4 以上",
    });
  try {
    // Asked first: a phone asks only right after a press.
    if ((await Notification.requestPermission()) !== "granted")
      return void toast.error("没有允许通知", {
        description: "在 iPhone 的设置里找到 Sunshine，打开通知",
      });
    await send(manager);
    toast.success("推送已发出", { description: "退到桌面，再点那条通知" });
  } catch (e) {
    toast.error("推送没有发出", {
      description: e instanceof ApiError ? e.message : `手机没有做成：${String(e)}`,
    });
  }
}
