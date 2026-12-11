import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { Loader } from "@sunshine/ui/components/motion/loader";
import { Skeleton } from "@sunshine/ui/components/skeleton";
import { useRouter, useRouterState, type ErrorComponentProps } from "@tanstack/react-router";
import { useState } from "react";
import { errorText } from "@/lib/error-text";
import { titleOf } from "@/lib/titles";

/**
 * What a page shows while its data is on the way: the outline of a list page's head and rows,
 * and that it is waiting.
 */
export function Pending() {
  // The page's own head is only read once its data is in: until then this is its title.
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <div className="flex flex-col gap-10">
      <title>{titleOf(pathname)}</title>
      <div className="flex min-h-10 items-center justify-between gap-6">
        <Skeleton className="h-6 w-24 rounded-full" />
        <Loader variant="dots" size={20} className="text-muted-foreground" />
      </div>
      <div className="flex flex-col">
        {["w-2/3", "w-1/2", "w-3/5"].map((w) => (
          <div key={w} className="flex min-h-14 items-center gap-6 py-3">
            <Skeleton className={`h-4 rounded-full ${w}`} />
            <Skeleton className="ml-auto h-6 w-16 rounded-full" />
          </div>
        ))}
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

/**
 * The run board while it is read (#72 common): blocks the size of its figures and rows, no
 * spinner.
 */
export function BoardPending() {
  return (
    <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_17.5rem] xl:gap-0">
      <div className="flex min-w-0 flex-col gap-12 xl:pr-10">
        <div className="grid grid-cols-2 gap-x-6 gap-y-8 lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]">
          {["w-48", "w-16", "w-16", "w-12"].map((w, i) => (
            <div key={i} className={`flex flex-col gap-3 ${i > 0 ? "max-md:hidden" : ""}`}>
              <Skeleton className="h-4 w-20 rounded-full" />
              <Skeleton className={`h-10 rounded-full ${w}`} />
            </div>
          ))}
        </div>
        <div className="flex flex-col">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex min-h-16 items-center gap-6">
              <Skeleton className="h-4 w-32 rounded-full" />
              <Skeleton className="h-4 w-16 rounded-full" />
              <Skeleton className="ml-auto h-4 w-24 rounded-full" />
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-6 border-l border-border pl-10 max-xl:hidden">
        <Skeleton className="h-5 w-24 rounded-full" />
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-4 w-full rounded-full" />
        ))}
      </div>
    </div>
  );
}

/** A strategy's run page while it is read (#72 common): its head, figure, curve and blocks. */
export function RunPending() {
  return (
    <div className="flex flex-col gap-10">
      <div className="flex min-h-10 items-center justify-between gap-6">
        <Skeleton className="h-6 w-40 rounded-full" />
        <Skeleton className="h-9 w-48 rounded-full max-md:hidden" />
      </div>
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] xl:gap-x-16">
        <div className="flex flex-col gap-6">
          <Skeleton className="h-4 w-20 rounded-full" />
          <Skeleton className="h-10 w-48 rounded-full" />
          <Skeleton className="h-72 w-full rounded-3xl" />
        </div>
        <div className="flex flex-col gap-6">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-4 w-full rounded-full" />
          ))}
        </div>
      </div>
    </div>
  );
}
