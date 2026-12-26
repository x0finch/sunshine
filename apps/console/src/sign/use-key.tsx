import type { KeyRecord } from "@sunshine/shared/records";
import { initial, label, step } from "@sunshine/shared/machine";
import {
  challengeText,
  keyBinding,
  type Envelope,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import { isVenue, venueName, VENUES } from "@sunshine/venues/request";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "@/parts/toast";
import { ApiError, clockAhead, lockedKey, send, useMe } from "@/api";
import { Waits } from "@/parts/controls";
import { Sheet } from "@/parts/sheet";
import { open as unlock, timed, touch, whyUnsigned } from "./vault";

/** Uses a trade key for one signed question that trades nothing: the exchange stops one that is
 * bound to no IP and lies unused. */
export function UseKey(p: { of: KeyRecord; engine: string; onClose: () => void }) {
  const { of, engine, onClose } = p;
  const me = useMe();
  const client = useQueryClient();
  const [state, setState] = useState(() => initial("confirm_dialog"));
  const now = useRef(state);
  const move = (event: string) => {
    const next = step("confirm_dialog", now.current, event);
    if (next === null) return false;
    now.current = next.state;
    setState(next.state);
    return true;
  };

  const use = async () => {
    if (!me || !isVenue(of.venue) || !move("CONFIRM")) return;
    const venue = VENUES[of.venue];
    let envelope: Envelope;
    try {
      const locked = await lockedKey(of.id);
      const request: Extract<OwnerRequest, { kind: "use_key" }> = {
        id: crypto.randomUUID(),
        kind: "use_key",
        target: of.id,
        ...timed(await clockAhead()),
      };
      const { assertion, secret } = await touch(
        await challengeText(request),
        me.rp_id,
        locked.credential,
      );
      const signed = await venue.signQuery(
        venue.buildKeyInfoQuery(),
        await unlock(of.id, locked, secret),
        request.signed_at,
      );
      const bound = await keyBinding({ target: of.id, role: of.role, venue: of.venue });
      envelope = { request, assertion, sealed: await seal(engine, signed, bound), locked: null };
    } catch (e) {
      move("SIGN_FAILED");
      const [title, description] = whyUnsigned(e, "密钥没有用上");
      return void toast.error(title, { description });
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        toast.success(`交易密钥“${of.name}” 可以继续用了`);
        await client.invalidateQueries();
        onClose();
        return true;
      }
      move(r.state === "expired" ? "EXPIRED" : "RECEIVED");
      toast.error(r.state === "expired" ? "引擎没有回复，等它恢复后再试一次" : r.answer);
      await client.invalidateQueries();
    } catch (e) {
      move("RECEIVED");
      toast.error(e instanceof ApiError ? e.message : "提交时出错了");
    }
    now.current = initial("confirm_dialog");
    setState(now.current);
  };

  return (
    <Sheet
      open
      onClose={onClose}
      title={`用一次“${of.name}”`}
      foot={
        <Waits
          signs
          pendingLabel={label("confirm_dialog", state)}
          successLabel="已用过"
          onAction={async () => {
            if (!(await use())) throw new Error("not used");
          }}
        >
          用一次
        </Waits>
      }
    >
      <p className="text-muted-foreground">
        太久没用的交易密钥会被 {venueName(of.venue)} 停用。用一次只是查询账户，不下单。
      </p>
    </Sheet>
  );
}
