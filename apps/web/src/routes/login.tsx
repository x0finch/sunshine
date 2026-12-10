import { Button } from "@sunshine/ui/components/motion/button";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { MARKER, PAGE_TEXT } from "@/lib/database-trouble";

export const Route = createFileRoute("/login")({
  head: () => ({ meta: [{ title: "登录 · Sunshine" }] }),
  component: Login,
});

/** What a failed sign-in shows; Better Auth answers in English and by code. */
function signInError(error: { code?: string; status?: number; message?: string }): string {
  if (error.code === "AUTH_CANCELLED") return "通行密钥验证已取消或超时";
  if (error.message === MARKER.quota) return PAGE_TEXT.quota;
  if (error.status === 503 || (error.status ?? 0) >= 500) return PAGE_TEXT.unreachable;
  return "登录失败：这个通行密钥不属于本控制台的任何账号";
}

function Login() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signIn = async () => {
    setBusy(true);
    setError(null);
    const result = await authClient.signIn.passkey();
    setBusy(false);
    if (result.error) setError(signInError(result.error));
    else await navigate({ to: "/" });
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-12 px-6">
      <h1 className="text-lg font-semibold">Sunshine</h1>
      <div className="flex flex-col gap-6">
        <Button onClick={() => void signIn()} disabled={busy}>
          用通行密钥登录
        </Button>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}
