import type { KeyRecord } from "@sunshine/shared/records";
import { initial, label, step } from "@sunshine/shared/machine";
import {
  challengeText,
  keyBinding,
  type Envelope,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import { isVenue, VENUES } from "@sunshine/venues/request";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, clockAhead, lockedKey, send, useMe } from "@/api";
import { Do, Sheet, Why } from "@/parts/sheet";
import { open as unlock, timed, touch } from "./vault";

/** Uses a trade key for one signed question that trades nothing: the exchange stops one that is
 * bound to no IP and lies unused. */
export function UseKey(p: { of: KeyRecord; engine: string; onClose: () => void }) {
  const { of, engine, onClose } = p;
  const me = useMe();
  const client = useQueryClient();
  const [why, setWhy] = useState("");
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
    setWhy("");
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
      return setWhy(e instanceof ApiError ? e.message : "没有通过验证，什么都没发送");
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        toast.success(`交易密钥“${of.name}” 可以继续用了`);
        await client.invalidateQueries();
        return onClose();
      }
      move(r.state === "expired" ? "EXPIRED" : "RECEIVED");
      setWhy(r.state === "expired" ? "引擎没有回复，等它恢复后再试一次" : r.answer);
      await client.invalidateQueries();
    } catch (e) {
      move("RECEIVED");
      setWhy(e instanceof ApiError ? e.message : "提交时出错了");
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
        <>
          {why && <Why>{why}</Why>}
          <Do signs disabled={state !== "asking"} onClick={() => void use()}>
            {state === "asking" ? "验证一次" : label("confirm_dialog", state)}
          </Do>
        </>
      }
    >
      <p className="text-muted-foreground">
        没有绑定 IP 的交易密钥，太久不用会被交易所停用。这里只签一个查询，不下单。
      </p>
    </Sheet>
  );
}
