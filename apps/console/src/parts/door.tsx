import { Button } from "@/parts/controls";
import {
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
} from "@simplewebauthn/browser";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Activity, Fingerprint } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ApiError, post, queries } from "@/api";
import { start } from "@/begin";
import { useRunning } from "@/machine";

/** The page before one is let in: one question, one button. */
export function Door(p: {
  title: string;
  button: string;
  go: () => Promise<void>;
  to?: string;
  children?: ReactNode;
}) {
  const [task, at] = useRunning("page_task");
  const [why, setWhy] = useState("");
  const client = useQueryClient();
  const go = useNavigate();
  const run = async () => {
    task.send("START");
    try {
      await p.go();
      // Who one is now, before the page that asks for it is drawn.
      await client.fetchQuery({ ...queries.me, staleTime: 0 });
      start.send("SIGNED_IN");
      await go({ href: p.to ?? "/orders", replace: true });
    } catch (e) {
      setWhy(e instanceof ApiError ? e.message : "没有通过通行密钥验证，请再试一次");
      task.send("FAILED");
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
        <span className="flex size-9 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Activity className="size-5" />
        </span>
        <h1 className="text-[1.4375rem] font-semibold text-title">{p.title}</h1>
        {p.children}
        {at === "failed" && (
          <p role="alert" className="text-sm text-destructive">
            {why}
          </p>
        )}
        <Button type="submit" size="lg" disabled={at === "running"}>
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
        "这个通行密钥不能用来加密交易密钥，以后签不了单。请存到 iCloud 钥匙串（iOS 18.4 以上）或 Google 密码管理工具",
      );
    await post(`/api/${path}`, { ...proof, response });
  };
