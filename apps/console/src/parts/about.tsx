import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { queries } from "@/api";
import { ago } from "@/words";
import { Sheet } from "./sheet";

/** The commit the Release workflow built; nothing when it was built by hand. */
const BUILD = String(import.meta.env.VITE_BUILD ?? "").slice(0, 7);

/** What runs here, and whether it does. */
export function About(p: { open: boolean; onClose: () => void }) {
  const { data } = useQuery(queries.board);
  const { link, engine, venues } = data ?? {};
  return (
    <Sheet {...p} title="关于">
      <dl className="grid grid-cols-[5.5rem_1fr] gap-x-4 gap-y-2.5 leading-6 tabular-nums [&_dt]:text-muted-foreground">
        <dt>版本</dt>
        <dd>{BUILD || "本地"}</dd>
        <dt>引擎</dt>
        <dd className={link?.state === "online" ? "text-success" : "text-warning"}>
          {label("engine_link", link?.state ?? "offline")}
          {engine?.demo && <span className="text-warning">，模拟盘</span>}
        </dd>
        <dt>上次连接</dt>
        <dd>{link?.last_seen ? ago(link.last_seen) : "还没有"}</dd>
        {venues?.map((v) => (
          <div key={v.id} className="contents">
            <dt>{v.name} 接口</dt>
            <dd>第 {v.n} 版</dd>
          </div>
        ))}
      </dl>
    </Sheet>
  );
}
