import type { ButtonState } from "@sunshine/ui/components/motion/button";
import { isRedirect, redirect, useRouter } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import { errorText } from "./error-text";
import { assertOver } from "./passkey-assert";
import { currentUser } from "./server/console-fns";

/** Where an action that calls the server is, shown on the button that started it. */
export type Step = "connecting" | "passkey" | "sending";

const WORDS: Record<Step, string> = {
  connecting: "正在连接",
  passkey: "等待通行密钥",
  sending: "正在提交",
};

/**
 * One action at a time on a page: the button that started it shows where it is, every other
 * button waits, and a second click does nothing. A failure leaves its reason in `error` until
 * the next action or `dismiss`, which a dialog calls as it closes so that opening it again
 * starts clean; a server function that finds the session gone sends the browser to sign-in.
 */
export function useAction() {
  const router = useRouter();
  const lock = useRef(false);
  const [running, setRunning] = useState<{ key: string; step: Step } | null>(null);
  const [failed, setFailed] = useState<{ key: string; text: string } | null>(null);

  const run = useCallback(
    async (key: string, work: (step: (s: Step) => void) => Promise<void>, first: Step) => {
      if (lock.current) return;
      lock.current = true;
      setFailed(null);
      setRunning({ key, step: first });
      try {
        await work((step) => setRunning({ key, step }));
      } catch (e) {
        if (isRedirect(e)) await router.navigate(router.resolveRedirect(e).options);
        else setFailed({ key, text: errorText(e) });
      } finally {
        lock.current = false;
        setRunning(null);
      }
    },
    [router],
  );

  const dismiss = useCallback(() => setFailed(null), []);

  return {
    run,
    dismiss,
    busy: running !== null,
    /** Whether `key` is the action under way. */
    active: (key: string) => running?.key === key,
    /** Why the last action failed, if it did. */
    error: failed?.text ?? null,
    /** Why `key` failed, if it was the last action and it did. */
    errorOf: (key: string) => (failed?.key === key ? failed.text : null),
    /** The props of the StatefulButton that starts `key`. */
    button: (key: string): { state: ButtonState; loadingText?: string; disabled: boolean } =>
      running?.key === key
        ? { state: "loading", loadingText: WORDS[running.step], disabled: true }
        : { state: "idle", disabled: running !== null },
  };
}

/**
 * The human's passkey over `id`, once the server has answered: a machine that was asleep is
 * woken, and an ended session is found, before the human is asked for anything. The challenge
 * is the id itself, so the prompt itself needs nothing from the server.
 */
export async function passkeyOver(step: (s: Step) => void, id: string) {
  step("connecting");
  if (!(await currentUser())) throw redirect({ to: "/login" });
  step("passkey");
  const assertion = await assertOver(id);
  step("sending");
  return assertion;
}
