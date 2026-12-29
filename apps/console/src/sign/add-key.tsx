import { queries } from "@/api";
import { useAsk } from "@/parts/confirm";
import type { KeyRecord } from "@sunshine/shared/records";
import { Input, Pick } from "@/parts/controls";
import { exchangeName, secretWord, signerOf, SIGNERS } from "@sunshine/capabilities/sign";
import { initial, label, step } from "@sunshine/shared/machine";
import {
  challengeText,
  keyBinding,
  type Envelope,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import { seal } from "@sunshine/shared/seal";
import type { KeysPage } from "@sunshine/shared/views";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "@/parts/toast";
import { ApiError, clockAhead, send, useMe } from "@/api";
import { useRunning } from "@/machine";
import { Do, Sheet } from "@/parts/sheet";
import { useOf } from "@/words";
import { alone } from "./alone";
import { lock, NoPrf, NotSeen, timed, touch, whyUnsigned, wipe } from "./vault";

const NAMES = Object.entries(SIGNERS).map(([id, { name }]) => [id, name] as const);

const secretsOf = (capability: string) => Object.keys(signerOf(capability)!.secrets);

/** Puts one exchange key into the library. One the owner signs with leaves this device only locked;
 * one the engine signs with only sealed for the engine. */
export function AddKey(p: {
  library: KeysPage;
  /** The one that is missing; without it, the first there is. */
  wanted?: { capability: string; secret: string };
  onClose: () => void;
  /** Called once the library shows it. */
  onAdded?: (id: string) => void;
}) {
  const { library, onClose } = p;
  const me = useMe();
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [wrong, setWrong] = useState<Record<string, string>>({});
  const [sheet, at] = useRunning("key_sheet");
  const [unnamed, setUnnamed] = useState<KeyRecord | null>(null);
  const [called, setCalled] = useState("");
  const ask = useAsk();
  const [state, setState] = useState(() => initial("confirm_dialog"));
  const now = useRef(state);
  const move = (event: string) => {
    const next = step("confirm_dialog", now.current, event);
    if (next === null) return false;
    now.current = next.state;
    setState(next.state);
    return true;
  };
  useLayoutEffect(alone, []);
  const [capability, setCapability] = useState<string>(p.wanted?.capability ?? NAMES[0]![0]);
  const [secretName, setSecretName] = useState(p.wanted?.secret ?? secretsOf(capability)[0]!);
  const exchange = signerOf(capability)!;
  const { fields: keyFields, signing } = exchange.secrets[secretName]!;
  if (!library.seal_key)
    return <Sheet open onClose={onClose} title="引擎还没连上，连上后才能添加密钥" />;

  const save = async () => {
    const key = Object.fromEntries(keyFields.map((f) => [f.name, (values[f.name] ?? "").trim()]));
    if (Object.values(key).some((v) => !v))
      return setWrong(
        Object.fromEntries(keyFields.filter((f) => !key[f.name]).map((f) => [f.name, "还没填"])),
      );
    if (Object.values(key).some((v) => !/^[ -~]+$/.test(v)))
      return setWrong(
        Object.fromEntries(
          keyFields
            .filter((f) => !/^[ -~]+$/.test(key[f.name]!))
            .map((f) => [f.name, "里面有中文或特殊字符，请重新复制"]),
        ),
      );
    if (!me || !move("CONFIRM")) return;
    setWrong({});
    let envelope: Envelope;
    try {
      const times = timed(await clockAhead());
      const request: Extract<OwnerRequest, { kind: "add_key" }> = {
        id: crypto.randomUUID(),
        kind: "add_key",
        target: crypto.randomUUID(),
        name: name.trim(),
        capability,
        secret: secretName,
        ...times,
      };
      const { assertion, secret } = await touch(await challengeText(request), me.rp_id);
      // Of a key it does not keep the engine learns from one signed question, never from the key.
      try {
        const told =
          signing === "manual"
            ? await exchange.signQuery(exchange.buildKeyInfoQuery(), key, request.signed_at)
            : key;
        envelope = {
          request,
          assertion,
          sealed: await seal(library.seal_key, told, await keyBinding(request)),
          locked:
            signing === "manual"
              ? await lock(request.target, key, secret, assertion.credentialId)
              : null,
        };
      } finally {
        wipe(secret);
      }
    } catch (e) {
      move("SIGN_FAILED");
      const [title, description] =
        e instanceof NotSeen || e instanceof ApiError
          ? whyUnsigned(e, "密钥没有添加")
          : e instanceof NoPrf
            ? [
                "这个通行密钥不能用来加密，密钥没有添加",
                "请用 iCloud 钥匙串（iOS 18.4 以上）或 Google 密码管理工具里的",
              ]
            : ["加密时出错了，密钥没有添加", "可以再试一次"];
      return void toast.error(title, { description });
    }
    move("SIGNED");
    try {
      const r = await send(envelope);
      if (r.state === "applied") {
        // The sheet may stay to ask for a name; what was typed must not stay with it.
        setValues({});
        toast.success(
          `${secretWord(capability, secretName)}密钥${name.trim() && `“${name.trim()}”`} 已添加`,
        );
        await client.invalidateQueries();
        const { target } = envelope.request;
        p.onAdded?.(target);
        const added = client.getQueryData(queries.keys.queryKey)?.keys.find((k) => k.id === target);
        if (!added || added.account_name) return onClose();
        setUnnamed(added);
        return sheet.send("ADDED_UNNAMED");
      }
      move(r.state === "expired" ? "EXPIRED" : "RECEIVED");
      const at = r.state !== "expired" && keyFields.find((f) => f.wrong === r.answer);
      if (at) setWrong({ [at.name]: r.answer });
      else toast.error(r.state === "expired" ? "引擎没有回复。先关掉这里看一下结果" : r.answer);
    } catch (e) {
      move("RECEIVED");
      toast.error(e instanceof ApiError ? e.message : "提交时出错了");
    }
    if (now.current !== "undelivered") {
      now.current = initial("confirm_dialog");
      setState(now.current);
    }
  };

  if (at === "naming" && unnamed) {
    const usual = `账户@${unnamed.account.slice(-4)}`;
    const chosen = called.trim() || usual;
    return (
      <Sheet
        open
        onClose={onClose}
        title="这个账户叫什么？"
        foot={
          <>
            <Do form="account">保存</Do>
            <Do second onClick={onClose}>
              先不起名
            </Do>
          </>
        }
      >
        <form
          id="account"
          className="flex flex-col gap-3.5 pb-1"
          onSubmit={(e) => {
            e.preventDefault();
            onClose();
            ask({
              title: "给账户起名",
              button: "保存",
              wish: {
                kind: "rename",
                target: `account:${unnamed.capability}:${unnamed.account}`,
                name: chosen,
              },
              done: called.trim() ? `账户“${chosen}” 已起名` : `${chosen} 已保存`,
              asked: true,
            });
          }}
        >
          <p className="text-muted-foreground">
            {exchangeName(unnamed.capability)} 只给了编号，尾号 {unnamed.account.slice(-4)}
            。起个名字，以后好认。
          </p>
          <Input
            className="h-10 text-foreground"
            maxLength={40}
            aria-label="账户名字"
            placeholder={usual}
            value={called}
            onChange={(e) => setCalled(e.target.value)}
          />
        </form>
      </Sheet>
    );
  }

  const field = "flex flex-col gap-1.5 text-[0.8125rem] text-muted-foreground";
  return (
    <Sheet
      open
      onClose={onClose}
      title="添加密钥"
      foot={
        <>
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
        {NAMES.length > 1 && (
          <div className="flex items-center justify-between">
            交易所
            <Pick
              label="交易所"
              value={capability}
              items={NAMES}
              set={(to) => {
                setCapability(to);
                setSecretName(secretsOf(to)[0]!);
              }}
            />
          </div>
        )}
        <div className="flex items-center justify-between">
          用途
          <Pick
            label="用途"
            value={secretName}
            items={secretsOf(capability).map((name) => [name, useOf(capability, name)] as const)}
            set={setSecretName}
          />
        </div>
        {keyFields.map((f) => (
          <div key={f.name} className={field}>
            <label htmlFor={`key-${f.name}`}>{f.label}</label>
            <Input
              id={`key-${f.name}`}
              className="h-10 text-foreground"
              aria-invalid={!!wrong[f.name]}
              aria-describedby={`why-${f.name}`}
              type="password"
              autoComplete="off"
              enterKeyHint="next"
              spellCheck={false}
              value={values[f.name] ?? ""}
              onChange={(e) => {
                setValues((v) => ({ ...v, [f.name]: e.target.value }));
                setWrong(({ [f.name]: _, ...rest }) => rest);
              }}
            />
            {wrong[f.name] && (
              <p role="alert" id={`why-${f.name}`} className="text-destructive">
                {wrong[f.name]}
              </p>
            )}
          </div>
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
