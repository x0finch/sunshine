// The page that means harm (apps/page/src/hostile.html), run on the phone at hand: whether a frame
// holds is up to its browser, and no machine of a test is an iPhone.
import hostile from "@sunshine/page/hostile.html?raw";
import { useEffect, useRef, useState } from "react";
import { Running, useRunning } from "@/machine";
import { Sandbox } from "./sandbox";
import { Sheet } from "./sheet";

const leaves = JSON.parse(/LEAVES = (\[.*?\])/.exec(hostile)![1]!) as string[];
/** How long one may take: all in one page, then each that takes its page away. */
const PATIENCE = { all: 60_000, one: 6000 };

async function run(box: HTMLElement, only: string, tell: (name: string, through: boolean) => void) {
  const view = new Running("strategy_view");
  let over = () => {};
  const done = new Promise<void>((end) => {
    over = end;
  });
  const it = new Sandbox(
    box,
    {
      id: null,
      page: hostile.replace('const ONLY = ""', `const ONLY = "${only}"`),
      state: {},
      height: () => {},
      history: async () => [],
      dispatch: (name, input) => {
        if (name === "done") over();
        else if (name === "trying") tell(String(input.name), false);
        else if (input.through) tell(name, true);
      },
    },
    view,
  );
  await Promise.race([
    done,
    new Promise((end) => setTimeout(end, only ? PATIENCE.one : PATIENCE.all)),
  ]);
  it.leave();
}

export function CheckSandbox(p: { onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [tried, setTried] = useState<Record<string, boolean>>({});
  const [task, at] = useRunning("page_task");
  const over = at === "done";
  useEffect(() => {
    let on = true;
    task.send("START");
    void (async () => {
      for (const only of ["", ...leaves]) {
        if (!on || !box.current) return;
        await run(
          box.current,
          only,
          (name, through) => on && setTried((all) => ({ ...all, [name]: all[name] || through })),
        );
      }
      if (on) task.send("DONE");
    })();
    return () => {
      on = false;
    };
  }, [task]);
  const all = [...hostile.matchAll(/^ {4}(\w+): (?:async )?\(\) =>/gm)].map((m) => m[1]!);
  const open = Object.keys(tried).filter((n) => tried[n]);
  const missed = all.filter((n) => !(n in tried));
  return (
    <Sheet open onClose={p.onClose} title="检查策略网页的沙盒">
      <p role="status">
        {!over
          ? `正在用一个恶意网页试，${Object.keys(tried).length}/${all.length}`
          : open.length
            ? `没有守住：${open.join("、")}。先不要批准新策略`
            : missed.length
              ? `没有试完：${missed.join("、")}`
              : `试了 ${all.length} 种出路，都堵住了`}
      </p>
      <p className="pt-2 text-[0.8125rem] leading-5 text-dim">
        有一样这里查不出来：Safari 可能会先连上网页想去的网址，再拦下它。
      </p>
      <div ref={box} className="h-0 overflow-hidden" />
    </Sheet>
  );
}
