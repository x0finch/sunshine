import { Button } from "@sunshine/kit/button";
import { Input } from "@sunshine/kit/input";
import { hex, fromBase64Url, sha256 } from "@sunshine/shared/bytes";
import { Fingerprint } from "lucide-react";
import { useEffect, useState } from "react";
import type { Algorithm } from "./algorithms.ts";
import { RP_ID } from "./api.ts";
import { keep, NoPrf } from "./vault.ts";

export const fingerprint = async (sealKey: string): Promise<string> =>
  hex(await sha256(fromBase64Url(sealKey)))
    .slice(0, 16)
    .replace(/(.{4})(?=.)/g, "$1 ");

/** Puts the trade key on this phone. It is typed here, kept here and never sent. */
export function KeyForm(p: { algorithm: string; a: Algorithm; engine: string; done: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [print, setPrint] = useState("");
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => void fingerprint(p.engine).then(setPrint), [p.engine]);
  const save = async () => {
    const key = Object.fromEntries(p.a.fields.map((f) => [f.name, (values[f.name] ?? "").trim()]));
    if (Object.values(key).some((v) => !v)) return setWhy("三项都要填");
    setBusy(true);
    setWhy("");
    try {
      await keep(p.algorithm, key, p.engine, RP_ID);
      p.done();
    } catch (e) {
      setWhy(
        e instanceof NoPrf
          ? "这台手机的通行密钥不能用来加密，请换系统自带的通行密钥（iOS 18 或 Android 14 以上）"
          : "没有通过通行密钥验证，什么都没存",
      );
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-col gap-2">
        <h1 className="text-xl font-semibold">把 {p.a.name} 交易密钥存到这台手机</h1>
        <p className="text-sm leading-6 text-muted-foreground">
          密钥只存在这台手机上，用你的指纹或面容加密，不会发给任何人。它要绑定引擎的
          IP，并且不能有提币权限。
        </p>
      </div>
      {p.a.fields.map((f) => (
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
      <p className="text-sm leading-6 text-muted-foreground">
        核对引擎指纹：<span className="font-mono text-foreground">{print}</span>
        <br />
        它要和引擎启动时日志里的那一行一样。不一样就不要存。
      </p>
      {why && (
        <p role="alert" className="text-sm text-destructive">
          {why}
        </p>
      )}
      <Button type="submit" size="lg" disabled={busy}>
        <Fingerprint data-icon="inline-start" />
        指纹一样，加密保存
      </Button>
    </form>
  );
}
