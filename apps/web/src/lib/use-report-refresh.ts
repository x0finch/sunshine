// 刷新 as it goes: asked, then read again while the strategy or source answers. It has answered
// when the kept report is newer than the one shown when it was asked; when none comes in time,
// or the ask could not be stored, the page says so instead of falling silent.
import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { refreshReport } from "@/lib/server/console-fns";

export type RefreshState =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "unanswered" }
  | { kind: "failed" };

// The strategy's node takes the request within a few seconds.
const REREAD_MS = [2000, 3000, 5000, 5000];

export function useReportRefresh(
  strategy: string,
  madeAt: string | null,
): { state: RefreshState; ask: () => Promise<void> } {
  const router = useRouter();
  const [state, setState] = useState<RefreshState>({ kind: "idle" });
  const latest = useRef(madeAt);
  useEffect(() => {
    latest.current = madeAt;
  }, [madeAt]);
  const ask = useCallback(async () => {
    const before = latest.current;
    setState({ kind: "asking" });
    try {
      await refreshReport({ data: strategy });
    } catch {
      setState({ kind: "failed" });
      return;
    }
    for (const ms of REREAD_MS) {
      await new Promise((done) => setTimeout(done, ms));
      await router.invalidate();
      if (latest.current !== before) {
        setState({ kind: "idle" });
        return;
      }
    }
    setState({ kind: "unanswered" });
  }, [router, strategy]);
  return { state, ask };
}
