import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { ApprovalValue } from "@/components/approval-value";
import { Badge } from "@/components/badge";
import { authClient } from "@/lib/auth-client";
import { consoleInitialized } from "@/lib/server/console-fns";
import { signedIn } from "@/lib/session";
import { useAction, type Step } from "@/lib/use-action";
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
  const action = useAction();

  /** The prompt only once the server has answered: a machine that was asleep is woken first. */
  const reach = async (step: (s: Step) => void) => {
    await consoleInitialized();
    step("passkey");
  };

  const signIn = () =>
    action.run(
      "sign-in",
      async (step) => {
        await reach(step);
        const r = await authClient.signIn.passkey();
        if (r?.error) throw new Error("登录失败");
        step("sending");
        signedIn.remember();
        await navigate({ to: "/" });
      },
      "connecting",
    );

  const create = () =>
    action.run(
      "create",
      async (step) => {
        await reach(step);
        const r = await authClient.passkey.addPasskey({
          createSession: true,
          returnWebAuthnResponse: true,
        });
        if (r.error || !("webauthn" in r)) {
          throw new Error(r.error?.status === 403 ? "控制台已初始化" : "创建失败");
        }
        const spki = r.webauthn.response.response.publicKey;
        if (!spki) throw new Error("此浏览器未返回公钥");
        setMade({ credentialId: r.webauthn.response.id, publicKeySpki: spki });
      },
      "connecting",
    );

  return (
    <main
      className={`mx-auto flex min-h-dvh flex-col justify-center gap-10 px-5 py-12 ${made ? "max-w-2xl" : "max-w-sm"}`}
    >
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-lg font-semibold">Sunshine</h1>
        {!ready && !made && <Badge tone="warning">未初始化</Badge>}
        {made && <Badge tone="success">已创建</Badge>}
      </div>
      {made ? (
        <>
          <ApprovalValue {...made} />
          <div className="flex justify-end">
            <Button onClick={() => void navigate({ to: "/" })}>进入控制台</Button>
          </div>
        </>
      ) : (
        <StatefulButton
          size="lg"
          className="w-full"
          {...action.button(ready ? "sign-in" : "create")}
          icon={<Fingerprint />}
          onClick={() => void (ready ? signIn() : create())}
        >
          {ready ? "用通行密钥登录" : "创建通行密钥"}
        </StatefulButton>
      )}
      {action.error && <p className="text-sm text-destructive">{action.error}</p>}
    </main>
  );
}
