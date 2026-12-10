import { Button } from "@sunshine/ui/components/motion/button";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ApprovalValue } from "@/components/approval-value";
import { Title } from "@/components/rows";
import { authClient } from "@/lib/auth-client";
import { consoleInitialized } from "@/lib/server/console-fns";
import { signedIn } from "@/lib/session";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/login")({
  head,
  // Signed out, or sent here by a server function that found no session.
  beforeLoad: () => signedIn.forget(),
  loader: () => consoleInitialized(),
  component: Login,
});

// A console nobody has set up offers to register its one passkey; the same passkey can approve
// once the human sets its value on the engine and the signer. After that, only sign-in.
function Login() {
  const ready = Route.useLoaderData();
  const navigate = useNavigate();
  const [made, setMade] = useState<{ credentialId: string; publicKeySpki: string } | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  const signIn = async () => {
    setBusy(true);
    setError(undefined);
    const r = await authClient.signIn.passkey();
    setBusy(false);
    if (r?.error) setError("登录失败");
    else await navigate({ to: "/" });
  };

  const create = async () => {
    setBusy(true);
    setError(undefined);
    const r = await authClient.passkey.addPasskey({
      createSession: true,
      returnWebAuthnResponse: true,
    });
    setBusy(false);
    if (r.error || !("webauthn" in r)) {
      setError(r.error?.status === 403 ? "控制台已初始化" : "创建失败");
      return;
    }
    const spki = r.webauthn.response.response.publicKey;
    if (!spki) {
      setError("此浏览器未返回公钥");
      return;
    }
    setMade({ credentialId: r.webauthn.response.id, publicKeySpki: spki });
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-12 px-6 py-12">
      <Title as="h1" state={ready || made ? undefined : "未初始化"}>
        Sunshine
      </Title>
      {made ? (
        <>
          <ApprovalValue {...made} />
          <div>
            <Button onClick={() => void navigate({ to: "/" })}>进入控制台</Button>
          </div>
        </>
      ) : (
        <div>
          <Button disabled={busy} onClick={() => void (ready ? signIn() : create())}>
            {ready ? "用通行密钥登录" : "创建通行密钥"}
          </Button>
        </div>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </main>
  );
}
