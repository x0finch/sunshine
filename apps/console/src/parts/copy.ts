import type { People } from "@sunshine/shared/views";
import { toast } from "sonner";

export const copy = (text: string, done = "已复制") =>
  navigator.clipboard.writeText(text).then(
    () => toast.success(done),
    () => toast.error("复制不了，请长按选中"),
  );

/** What the engine's setting OWNER_KEYS holds. */
export const ownerKeys = ({ owner }: People) =>
  JSON.stringify(owner.keys.map((k) => ({ credential_id: k.id, spki: k.spki })));
