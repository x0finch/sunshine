import { Button, buttonVariants } from "@sunshine/kit/button";
import { Input } from "@sunshine/kit/input";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/kit/tabs";
import { cn } from "@sunshine/kit/utils";
import { fromBase64Url, hex, sha256 } from "@sunshine/shared/bytes";
import { initial, label, step } from "@sunshine/shared/machine";
import {
  challengeText,
  keyBinding,
  REQUEST_SECONDS,
  type OwnerRequest,
} from "@sunshine/shared/requests";
import type { KeysPage } from "@sunshine/shared/views";
import { Fingerprint } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ALGORITHMS } from "./algorithms.ts";
import { ApiError, CONSOLE, library, me, RP_ID, settle } from "./api.ts";
import { NotYou, Screen } from "./screen.tsx";
import { seal } from "./seal.ts";
import { lock, NoPrf, touch } from "./vault.ts";

const back = `${CONSOLE}/keys`;
const fingerprint = async (sealKey: string): Promise<string> =>
  hex(await sha256(fromBase64Url(sealKey)))
    .slice(0, 16)
    .replace(/(.{4})(?=.)/g, "$1 ");

const stamp = (ahead: number) => new Date(Date.now() + ahead);
// The same choice as the console's tabs: plain, and the chosen one filled.
const LIST = "w-full gap-1 bg-transparent! p-0!";
const TAB = "h-9! border-transparent! shadow-none! data-active:bg-secondary!";
type Role = "trade" | "read";
/** Puts one exchange key into the library. A trade key leaves this page only locked; a read-only
 * key only sealed for the engine. */
export function AddKey() {
  const [page, setPage] = useState<KeysPage | null>(null);
  const [out, setOut] = useState("");
  const [ahead, setAhead] = useState(0);
  const [role, setRole] = useState<Role>("trade");
  const [venueId, setVenue] = useState("");
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [print, setPrint] = useState("");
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

  useEffect(() => {
    const load = async () => {
      try {
        const who = await me();
        setAhead(who.ahead);
        if (who.role !== "owner") return setOut(who.role);
        const p = await library();
        setPage(p);
        setVenue((v) => v || (p.venues[0]?.id ?? ""));
        if (p.seal_key) setPrint(await fingerprint(p.seal_key));
      } catch (e) {
        setWhy(e instanceof ApiError ? e.message : "读不出来，请刷新");
      }
    };
    void load();
  }, []);

  if (out) return <NotYou role={out} then="/keys" />;
  const venue = page?.venues.find((v) => v.id === venueId);
  const algorithm = venue && ALGORITHMS[venue.algorithm];
  if (!page || !venue || !algorithm || !page.seal_key)
    return (
      <Screen>
        <p role="status" className="text-sm text-muted-foreground">
          {why ||
            (!page
              ? "正在读取"
              : !page.seal_key
                ? "引擎还没有连接过"
                : !venue
                  ? "先批准一个交易所包"
                  : "要先更新签名页")}
        </p>
        <a href={back} className={cn(buttonVariants({ variant: "outline", size: "lg" }))}>
          返回
        </a>
      </Screen>
    );

  const save = async () => {
    const key = Object.fromEntries(
      algorithm.fields.map((f) => [f.name, (values[f.name] ?? "").trim()]),
    );
    if (!name.trim() || Object.values(key).some((v) => !v)) return setWhy("每一项都要填");
    if (Object.values(key).some((v) => !/^[ -~]+$/.test(v)))
      return setWhy("密钥只能是英文字母、数字和符号，请重新复制");
    if (!move("CONFIRM")) return;
    setWhy("");
    const at = stamp(ahead);
    const request: Extract<OwnerRequest, { kind: "add_key" }> = {
      id: crypto.randomUUID(),
      kind: "add_key",
      target: crypto.randomUUID(),
      name: name.trim(),
      role,
      venue: venue.id,
      signed_at: at.toISOString(),
      expires_at: new Date(at.getTime() + REQUEST_SECONDS * 1000).toISOString(),
    };
    let envelope: Parameters<typeof settle>[0];
    try {
      const { assertion, secret } = await touch(await challengeText(request), RP_ID);
      const trade = role === "trade";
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
        sealed: await seal(page.seal_key, told, await keyBinding(request)),
        locked: trade
          ? await lock(
              request.target,
              { key, engine: page.seal_key },
              secret,
              assertion.credentialId,
            )
          : null,
      };
    } catch (e) {
      move("SIGN_FAILED");
      return setWhy(
        e instanceof NoPrf
          ? "这个通行密钥不能用来加密，请用 iCloud 钥匙串（iOS 18.4 以上）或 Google 密码管理工具里的"
          : "没有通过验证，什么都没存",
      );
    }
    move("SIGNED");
    try {
      const r = await settle(envelope);
      if (r.state === "applied") return location.replace(back);
      move(r.state === "expired" ? "EXPIRED" : "RECEIVED");
      setWhy(r.state === "expired" ? "引擎没有回复。先回密钥页看一下结果" : r.answer);
    } catch (e) {
      move("RECEIVED");
      setWhy(e instanceof ApiError ? e.message : "提交时出错了");
    }
    if (now.current !== "undelivered") {
      now.current = initial("confirm_dialog");
      setState(now.current);
    }
  };

  return (
    <Screen>
      <form
        className="flex flex-1 flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h1 className="text-xl font-semibold">添加密钥</h1>
        <Tabs value={role} onValueChange={(v) => setRole(v as Role)}>
          <TabsList className={LIST}>
            <TabsTrigger value="trade" className={TAB}>
              交易
            </TabsTrigger>
            <TabsTrigger value="read" className={TAB}>
              只读
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {page.venues.length > 1 && (
          <Tabs value={venue.id} onValueChange={(v) => setVenue(String(v))}>
            <TabsList className={LIST} aria-label="交易所">
              {page.venues.map((v) => (
                <TabsTrigger key={v.id} value={v.id} className={TAB}>
                  {v.name}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        <label className="flex flex-col gap-1.5 text-sm">
          名字
          <Input maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {algorithm.fields.map((f) => (
          <label key={f.name} className="flex flex-col gap-1.5 text-sm">
            {f.label}
            <Input
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={values[f.name] ?? ""}
              onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
            />
          </label>
        ))}
        <p className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted-foreground">引擎指纹（和引擎日志里的一样才能存）</span>
          <span className="font-mono">{print}</span>
        </p>
        <div className="mt-auto flex flex-col gap-3">
          {why && (
            <p role="alert" className="text-sm text-warning">
              {why}
            </p>
          )}
          <div className="flex gap-2">
            <a
              href={back}
              className={cn(buttonVariants({ variant: "outline", size: "lg" }), "flex-1")}
            >
              返回
            </a>
            <Button type="submit" size="lg" className="flex-[2]" disabled={state !== "asking"}>
              <Fingerprint data-icon="inline-start" />
              {state === "asking" ? "加密保存" : label("confirm_dialog", state)}
            </Button>
          </div>
        </div>
      </form>
    </Screen>
  );
}
