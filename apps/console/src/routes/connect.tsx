import { buttonVariants } from "@sunshine/kit/button";
import { cn } from "@sunshine/kit/utils";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { queries, useOwner } from "@/api";
import { copy, ownerKeys } from "@/parts/copy";
import { Loading, Sub } from "@/parts/frame";

export const Route = createFileRoute("/connect")({ component: Connect });

/** Where the Release workflow is; nothing when this was built by hand. */
const REPO = String(import.meta.env.VITE_REPO ?? "");
const small = cn(buttonVariants({ variant: "secondary" }), "h-9 rounded-full px-4");

function Step(p: { n: number; done: boolean; title: string; under: ReactNode; right?: ReactNode }) {
  return (
    <li className="flex items-start gap-4 px-5 py-3.5">
      <span
        aria-hidden
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full text-[0.8125rem] font-semibold tabular-nums",
          p.done ? "bg-primary text-primary-foreground" : "bg-card text-foreground",
        )}
      >
        {p.done ? <Check className="size-4" /> : p.n}
      </span>
      <span className="min-w-0 flex-1 pt-0.5">
        <span className="block text-[0.9375rem] leading-6 text-title">{p.title}</span>
        <span className="block text-[0.8125rem] leading-5 text-muted-foreground">{p.under}</span>
      </span>
      {p.right}
    </li>
  );
}
const Open = ({ label, path }: { label: string; path: string }) =>
  REPO && (
    <a className={small} aria-label={label} href={REPO + path} target="_blank" rel="noreferrer">
      打开
    </a>
  );

/** How the engine comes to know the owner. He carries his public key there himself: an engine
 * that took it from here would take anybody's from whoever holds this server. */
function Connect() {
  const owner = useOwner();
  const { data: people } = useQuery({ ...queries.people, enabled: owner });
  const { data: board } = useQuery(queries.board);
  if (!people || !board) return <Loading title="连接引擎" back="/settings" />;
  const online = board.link.state === "online";
  const known = board.knows_owner;
  return (
    <Sub title="连接引擎" back="/settings">
      <ol>
        <Step
          n={1}
          done={known}
          title="复制你的公钥"
          under="引擎靠它认出你的签名，不是秘密"
          right={
            <button
              type="button"
              className={small}
              aria-label="复制公钥"
              onClick={() => void copy(ownerKeys(people), "已复制公钥")}
            >
              复制
            </button>
          }
        />
        <Step
          n={2}
          done={known}
          title="存到 GitHub"
          under="打开环境 release，在 Variables 里新建 OWNER_KEYS，粘贴后保存"
          right={<Open label="打开 GitHub 环境" path="/settings/environments" />}
        />
        <Step
          n={3}
          done={known}
          title="重新发布"
          under="打开最近一次发布，点 Re-run all jobs，再批准"
          right={<Open label="打开发布" path="/actions/workflows/release.yml" />}
        />
        <Step
          n={4}
          done={known && online}
          title="等引擎认出你"
          under={
            <span role="status">
              {known
                ? online
                  ? "引擎已经认出你"
                  : "引擎认识你，但现在离线"
                : online
                  ? "引擎已连接，还不认识你"
                  : board.link.last_seen
                    ? "引擎离线"
                    : "引擎还没有连接过"}
            </span>
          }
        />
      </ol>
      {known && online && (
        <Link
          to="/orders"
          className={cn(buttonVariants(), "mx-5 mt-4 flex h-13! rounded-full text-base!")}
        >
          开始使用
        </Link>
      )}
    </Sub>
  );
}
