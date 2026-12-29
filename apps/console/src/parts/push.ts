// Whether messages are pushed to this device, and turning that on and off.
import { secretHash, toBase64Url } from "@sunshine/shared/bytes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRunning } from "@/machine";
import { toast } from "@/parts/toast";
import { ApiError, post, queries } from "@/api";

// Without a service worker: https://webkit.org/blog/16535/meet-declarative-web-push/
declare global {
  interface Window {
    pushManager?: PushManager;
  }
}
/** On an iPhone only from the home screen, on a Mac in Safari, and in no other browser yet. */
export const takesPush = (): boolean => !!window.pushManager;
const mine = async (): Promise<PushSubscription | null> =>
  (await window.pushManager?.getSubscription()) ?? null;

/** Its key is made here and is good for this device alone. */
async function turnOn(manager: PushManager): Promise<void> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ]);
  const key = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  // One from before belongs to another key.
  await (await mine())?.unsubscribe();
  const made = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const { endpoint, keys } = made.toJSON();
  await post("/api/phones", {
    endpoint,
    p256dh: keys!.p256dh,
    auth: keys!.auth,
    public_key: toBase64Url(key),
    private_key: d,
  });
}

/** Also when one signs out: what comes after is for nobody here. */
export async function turnOff(): Promise<void> {
  const made = await mine();
  if (!made) return;
  await post("/api/phones/off", { phone: await secretHash(made.endpoint) });
  await made.unsubscribe();
}

export function usePush(owner: boolean) {
  const client = useQueryClient();
  const phones = useQuery({ ...queries.phones, enabled: owner }).data;
  const here = useQuery({
    queryKey: ["this phone"],
    queryFn: async () => {
      const made = await mine();
      return made ? await secretHash(made.endpoint) : null;
    },
    enabled: owner,
  });
  const [task, at] = useRunning("page_task");
  const known = phones !== undefined && !here.isPending;
  const set = async (on: boolean) => {
    const manager = window.pushManager;
    if (!manager) return;
    task.send("START");
    try {
      // Asked first: a phone asks only right after a press.
      if (on && (await Notification.requestPermission()) !== "granted")
        return void toast.error("没有允许通知", {
          description: "在这台设备的系统设置里，打开 Sunshine 的通知",
        });
      await (on ? turnOn(manager) : turnOff());
      toast.success(on ? "推送已打开" : "推送已关闭");
    } catch (e) {
      toast.error(on ? "推送没有打开" : "推送没有关闭", {
        description: e instanceof ApiError ? e.message : `这台设备没有做成：${String(e)}`,
      });
    } finally {
      await client.invalidateQueries({ queryKey: ["phones"] });
      await client.invalidateQueries({ queryKey: ["this phone"] });
      task.send("DONE");
    }
  };
  return {
    on: known ? !!here.data && phones.includes(here.data) : undefined,
    busy: at === "running",
    set,
  };
}
