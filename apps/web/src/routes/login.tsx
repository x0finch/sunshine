import { Button } from "@sunshine/ui/components/motion/button";
import { Field } from "@/components/field";
import { Envelope, Eye, EyeSlash, Lock } from "reicon-react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type { FormEvent } from "react";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/login")({
  head: () => ({ meta: [{ title: "登录 · Sunshine" }] }),
  component: Login,
});

// Better Auth answers in English; its codes for what a person can get wrong here, in Chinese.
const AUTH_ERROR: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "邮箱或密码不正确",
  INVALID_EMAIL: "邮箱格式不正确",
  INVALID_PASSWORD: "密码不正确",
  PASSWORD_TOO_SHORT: "密码太短，至少 12 位",
  PASSWORD_TOO_LONG: "密码太长",
  USER_ALREADY_EXISTS: "该邮箱已注册",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "该邮箱已注册",
};

function Login() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [shown, setShown] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    const result =
      mode === "in"
        ? await authClient.signIn.email({ email, password })
        : await authClient.signUp.email({ email, password, name: email });
    setBusy(false);
    if (result.error) {
      const { code, status, message } = result.error;
      // The allow-list's refusal is this server's own text, already Chinese.
      setError(
        AUTH_ERROR[code ?? ""] ??
          (status === 403 && message ? message : mode === "in" ? "登录失败" : "创建账号失败"),
      );
    } else await navigate({ to: "/" });
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-12 px-6">
      <h1 className="text-lg font-semibold">Sunshine</h1>
      <form onSubmit={submit} className="flex flex-col gap-6">
        <Field
          label="邮箱"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          leftIcon={<Envelope size={18} strokeWidth={2} />}
        />
        <Field
          label="密码"
          type={shown ? "text" : "password"}
          value={password}
          leftIcon={<Lock size={18} strokeWidth={2} />}
          rightIcon={
            <button
              type="button"
              aria-label={shown ? "隐藏密码" : "显示密码"}
              onClick={() => setShown(!shown)}
              className="text-muted-foreground"
            >
              {shown ? <EyeSlash size={18} strokeWidth={2} /> : <Eye size={18} strokeWidth={2} />}
            </button>
          }
          onChange={setPassword}
          autoComplete={mode === "in" ? "current-password" : "new-password"}
          error={error}
          reserveErrorLine
        />
        <Button type="submit" disabled={busy}>
          {mode === "in" ? "登录" : "创建账号"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setMode(mode === "in" ? "up" : "in")}>
          {mode === "in" ? "创建账号" : "登录"}
        </Button>
      </form>
    </main>
  );
}
