import { Skeleton } from "@sunshine/kit/skeleton";
import { cn } from "@sunshine/kit/utils";
import { Bell, House, Inbox, Settings } from "lucide-react";
import { floats } from "./glass";

/** Four places, each with its name, none behind another: a bar is for going, not for doing. */
export const NAV = [
  ["/orders", "审批", Inbox],
  ["/", "总览", House],
  ["/notices", "通知", Bell],
  ["/settings", "设置", Settings],
] as const;

export const GrayRows = () => (
  <div role="status" aria-label="正在读取">
    {[0, 1, 2, 3].map((i) => (
      <div key={i} className="flex min-h-[4.25rem] items-center px-5">
        <Skeleton className="h-4 w-48" />
      </div>
    ))}
  </div>
);
/** The app before it knows which page to show: the bar, where nothing is chosen yet, and rows. */
export const Opening = () => (
  <div className="opening min-h-svh">
    <div className="mx-auto w-full pt-[calc(var(--top)+3.375rem)] md:max-w-2xl">
      <GrayRows />
    </div>
    <div aria-hidden className="bar">
      <div className={cn("flex h-[3.875rem] flex-1 rounded-full p-1", floats)}>
        {NAV.map(([to, text, Icon]) => (
          <span
            key={to}
            className="flex flex-1 flex-col items-center justify-center gap-[0.1875rem] text-muted-foreground"
          >
            <Icon strokeWidth={1.9} className="size-[1.375rem]" />
            <span className="text-[0.6875rem] leading-none font-medium">{text}</span>
          </span>
        ))}
      </div>
    </div>
  </div>
);
