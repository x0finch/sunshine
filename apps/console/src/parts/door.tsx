import { Button } from "@sunshine/kit/button";
import {
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from "@simplewebauthn/browser";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Activity, Fingerprint } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ApiError, post, queries } from "@/api";

/** The page before one is let in: one question, one button. */
export function Door(p: {
  title: string;
  text: string;
  button: string;
  go: () => Promise<void>;
  to?: string;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState("");
  const client = useQueryClient();
  const go = useNavigate();
  const run = async () => {
    setBusy(true);
    setWhy("");
    try {
      await p.go();
      // Who one is now, before the page that asks for it is drawn.
      await client.fetchQuery({ ...queries.me, staleTime: 0 });
      await go({ href: p.to ?? "/", replace: true });
    } catch (e) {
      setWhy(e instanceof ApiError ? e.message : "没有通过通行密钥验证，请再试一次");
      setBusy(false);
    }
  };
  return (
    <main className="grid min-h-svh place-items-center bg-background p-6">
      <form
        className="flex w-full max-w-sm flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <span className="flex size-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
          <Activity className="size-5" />
        </span>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-semibold">{p.title}</h1>
          <p className="text-sm leading-6 text-muted-foreground">{p.text}</p>
        </div>
        {p.children}
        {why && (
          <p role="alert" className="text-sm text-destructive">
            {why}
          </p>
        )}
        <Button type="submit" size="lg" disabled={busy}>
          <Fingerprint data-icon="inline-start" />
          {p.button}
        </Button>
      </form>
    </main>
  );
}

/** Makes a passkey with a code from a human or an invitation. */
export const register =
  (path: "setup" | "invite") =>
  async (proof: Record<string, string>): Promise<void> => {
    const optionsJSON = await post<PublicKeyCredentialCreationOptionsJSON>(
      `/api/${path}/options`,
      proof,
    );
    const response = await startRegistration({ optionsJSON });
    const { prf } = response.clientExtensionResults as { prf?: { enabled?: boolean } };
    if (path === "setup" && !prf?.enabled)
      throw new ApiError(
        0,
        "这个通行密钥不能用来加密交易密钥，以后签不了单。请换手机系统自带的通行密钥（iOS 18 或 Android 14 以上）",
      );
    await post(`/api/${path}`, { ...proof, response });
  };
