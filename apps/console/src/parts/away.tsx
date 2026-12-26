import { cn } from "@sunshine/kit/utils";
import { Unplug } from "lucide-react";
import { LiquidBar } from "@/liquid/bar";
import { isPlace, type Place } from "@/places";
import { floats, Glass } from "./glass";
import { NAV } from "./opening";

/** The app when nothing can be reached: it stands as ever, with one thing to do.
 * Why is not said: the phone, the way there and the server all look the same from here.
 * Shown by the app itself, and in its stead when not even that can be had (`offline/`). */
export function Away(p: { trying?: boolean; again: () => void }) {
  const { pathname } = location;
  const at: Place = isPlace(pathname) ? pathname : "/";
  return (
    <>
      <main className="flex min-h-svh flex-col items-center justify-center gap-7 px-6 pb-(--under) text-center">
        <Unplug aria-hidden strokeWidth={0.5} className="size-[4.5rem] text-title" />
        <p role="alert" className="text-[0.9375rem] text-title">
          连不上服务
        </p>
        <button
          type="button"
          data-glass-host=""
          disabled={p.trying}
          onClick={p.again}
          className={cn("relative h-12 min-w-32 rounded-full px-7 font-medium", floats)}
        >
          <Glass />
          <span className="relative">{p.trying ? "正在连接" : "重试"}</span>
        </button>
      </main>
      <div className="bar">
        <LiquidBar
          label="主导航"
          at={at}
          go={(to) => location.assign(to)}
          items={NAV.map(([to, text, Icon]) => ({
            to,
            text,
            icon: <Icon strokeWidth={1.9} className="size-[1.375rem]" />,
          }))}
        />
      </div>
    </>
  );
}
