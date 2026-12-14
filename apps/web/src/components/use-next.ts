// Once the human has acted on one approval, the page moves on to the next thing waiting, or
// says that nothing else does.
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { nextWaiting, type Waiting } from "@/lib/next-waiting";
import { listEnableRequests, listPending } from "@/lib/server/console-fns";

export function useNext(here: Waiting) {
  const navigate = useNavigate();
  const [nothingElse, setNothingElse] = useState(false);
  const key = here.kind === "order" ? here.id : here.hash;
  const kind = here.kind;
  const go = useCallback(async () => {
    const [orders, requests] = await Promise.all([listPending(), listEnableRequests()]);
    const next = nextWaiting(
      kind === "order" ? { kind, id: key } : { kind, hash: key },
      orders,
      requests,
    );
    if (next === null) setNothingElse(true);
    else if (next.kind === "order") await navigate({ to: "/approve/$id", params: { id: next.id } });
    else await navigate({ to: "/manifest/$hash", params: { hash: next.hash } });
  }, [kind, key, navigate]);
  return { go, nothingElse };
}
