import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { TextShimmer } from "@sunshine/ui/components/motion/text-shimmer";
import { Skeleton } from "@sunshine/ui/components/skeleton";
import { useRouter, useRouterState, type ErrorComponentProps } from "@tanstack/react-router";
import { useState } from "react";
import { errorText } from "@/lib/error-text";
import { titleOf } from "@/lib/titles";

/** What a page shows while its data is on the way: its outline, and that it is waiting. */
export function Pending() {
  // The page's own head is only read once its data is in: until then this is its title.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <div role="status" className="flex flex-col gap-12">
      <title>{titleOf(pathname)}</title>
      <div className="flex items-center justify-between gap-6">
        <Skeleton className="h-7 w-40 rounded-full" />
        <TextShimmer className="text-sm text-muted-foreground">正在加载</TextShimmer>
      </div>
      <div className="flex flex-col gap-4">
        <Skeleton className="h-5 w-3/4 rounded-full" />
        <Skeleton className="h-5 w-1/2 rounded-full" />
        <Skeleton className="h-5 w-2/3 rounded-full" />
      </div>
    </div>
  );
}

/** What a page shows when its data did not arrive: why, and a way to ask again. */
export function Failed({ error }: ErrorComponentProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    try {
      await router.invalidate();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="alert" className="flex flex-col items-start gap-6">
      <p className="text-sm text-destructive">{errorText(error)}</p>
      <StatefulButton
        variant="secondary"
        state={busy ? "loading" : "idle"}
        loadingText="正在重试"
        onClick={() => void retry()}
      >
        重试
      </StatefulButton>
    </div>
  );
}
