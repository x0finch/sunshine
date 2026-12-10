import { Button } from "@sunshine/ui/components/motion/button";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/enroll")({
  head: () => ({ meta: [{ title: "创建通行密钥 · Sunshine" }] }),
  component: Enroll,
});

const LINK_INVALID = "这个链接已失效，请重新生成";

// The token is in the fragment, which the browser never sends to a server or puts in a log;
// it goes to the console only inside the registration requests.
function Enroll() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    setError(null);
    const token = location.hash.slice(1);
    const result = await authClient.passkey.addPasskey({ context: token, createSession: true });
    setBusy(false);
    if (!result?.error) {
      history.replaceState(null, "", location.pathname);
      await navigate({ to: "/" });
      return;
    }
    const cancelled = "code" in result.error && result.error.code === "AUTH_CANCELLED";
    setError(cancelled ? "通行密钥验证已取消或超时" : LINK_INVALID);
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-12 px-6">
      <h1 className="text-lg font-semibold">Sunshine</h1>
      <div className="flex flex-col gap-6">
        <Button onClick={() => void create()} disabled={busy}>
          创建通行密钥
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
