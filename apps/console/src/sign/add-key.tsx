import { Input } from "@sunshine/kit/input";
import { ALGORITHMS } from "@sunshine/shared/algorithms";
import { initial, label, step } from "@sunshine/shared/machine";
import {
  challengeText,
  keyBinding,
  REQUEST_SECONDS,
  type Envelope,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import type { KeysPage } from "@sunshine/shared/views";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, clockAhead, send, useMe } from "@/api";
import { Pick } from "@/parts/frame";
import { Do, Sheet, Why } from "@/parts/sheet";
import { ROLE, type Role } from "@/words";
import { lock, NoPrf, touch } from "./vault";

const timed = (ahead: number) => {
  const at = Date.now() + ahead;
  return {
    signed_at: new Date(at).toISOString(),
    expires_at: new Date(at + REQUEST_SECONDS * 1000).toISOString(),
  };
};

/** Puts one exchange key into the library. A trade key leaves this device only locked; a read-only
 * key only sealed for the engine. */
export function AddKey(p: { library: KeysPage; role: Role; onClose: () => void }) {
  const { library, onClose } = p;
  const me = useMe();
  const client = useQueryClient();
  const [role, setRole] = useState(p.role);
  const trade = role === "trade";
  const [venueId, setVenue] = useState(library.venues[0]?.id ?? null);
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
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
  const venue = library.venues.find((v) => v.id === venueId);
  const algorithm = venue && ALGORITHMS[venue.algorithm];
  if (!venue || !algorithm || !library.seal_key)
    return (
      <Sheet
        open
        onClose={onClose}
        title={
          !library.seal_key
            ? "引擎还没有连接过，不能添加密钥"
            : !venue
              ? "先批准一个交易所包，才能添加密钥"
              : "这个版本的页面还不认识这个交易所，请刷新"
        }
      />
    );

  const save = async () => {
    const key = Object.fromEntries(
      algorithm.fields.map((f) => [f.name, (values[f.name] ?? "").trim()]),
    );
    if (Object.values(key).some((v) => !v))
      return setWhy(`${algorithm.fields.map((f) => f.label).join("、")} 都要填`);
    if (Object.values(key).some((v) => !/^[ -~]+$/.test(v)))
      return setWhy("密钥只能是英文字母、数字和符号，请重新复制");
    if (!me || !move("CONFIRM")) return;
    setWhy("");
    let envelope: Envelope;
    try {
      const times = timed(await clockAhead());
      const request: Extract<OwnerRequest, { kind: "add_key" }> = {
        id: crypto.randomUUID(),
        kind: "add_key",
        target: crypto.randomUUID(),
        name: name.trim(),
        role,
        venue: venue.id,
        ...times,
      };
      const { assertion, secret } = await touch(await challengeText(request), me.rp_id);
      // The engine learns whose trade key it is from one signed question, never from the key.
      const told = trade
        ? await algorithm.sign(key, request.signed_at, {
            method: "GET",
            path: venue.identity,
            body: "",
          })
        : key;
      envelope = {
        request,
        assertion,
        sealed: await seal(library.seal_key, told, await keyBinding(request)),
        locked: trade ? await lock(request.target, key, secret, assertion.credentialId) : null,
      };
    } catch (e) {
      move("SIGN_FAILED");
      return setWhy(
        e instanceof NoPrf
          ? "这个通行密钥不能用来加密，请用 iCloud 钥匙串（iOS 18.4 以上）或 Google 密码管理工具里的"
          : e instanceof ApiError
            ? e.message
            : "没有通过验证，什么都没存",
      );
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        toast.success("已添加");
        await client.invalidateQueries();
        return onClose();
      }
      move(r.state === "expired" ? "EXPIRED" : "RECEIVED");
      setWhy(r.state === "expired" ? "引擎没有回复。先关掉这里看一下结果" : r.answer);
    } catch (e) {
      move("RECEIVED");
      setWhy(e instanceof ApiError ? e.message : "提交时出错了");
    }
    if (now.current !== "undelivered") {
      now.current = initial("confirm_dialog");
      setState(now.current);
    }
  };

  const field = "flex flex-col gap-1.5 text-[0.8125rem] text-muted-foreground";
  return (
    <Sheet
      open
      onClose={onClose}
      title="添加密钥"
      foot={
        <>
          {why && <Why>{why}</Why>}
          <Do signs form="key" disabled={state !== "asking"}>
            {state === "asking" ? "加密保存" : label("confirm_dialog", state)}
          </Do>
        </>
      }
    >
      <form
        id="key"
        className="flex flex-col gap-3.5 pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {library.venues.length > 1 && (
          <div className="flex items-center justify-between">
            交易所
            <Pick
              label="交易所"
              value={venueId}
              items={library.venues.map((v) => [v.id, v.name] as const)}
              set={setVenue}
            />
          </div>
        )}
        <div className="flex items-center justify-between">
          用途
          <Pick
            label="用途"
            value={role}
            items={[
              ["read", `${ROLE.read}，引擎用来查询`],
              ["trade", `${ROLE.trade}，你签名时用`],
            ]}
            set={setRole}
          />
        </div>
        {algorithm.fields.map((f) => (
          <label key={f.name} className={field}>
            {f.label}
            <Input
              className="h-10 text-foreground"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={values[f.name] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
            />
          </label>
        ))}
        <label className={field}>
          名字
          <Input
            className="h-10 text-foreground"
            maxLength={40}
            placeholder="可选"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      </form>
    </Sheet>
  );
}
