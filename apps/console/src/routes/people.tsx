import { Button } from "@sunshine/kit/button";
import { Input } from "@sunshine/kit/input";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Bot, Copy, Eye, Plus, User } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { queries, useOwner } from "@/api";
import { GlassMenu, GlassMenuContent, GlassMenuTrigger } from "@/glass/glass-menu";
import { useAsk } from "@/parts/confirm";
import {
  Beside,
  beside,
  Emblem,
  Item,
  Label,
  Loading,
  Parts,
  Quiet,
  Row,
  Sub,
} from "@/parts/frame";
import { floats } from "@/parts/glass";
import { Do, Sheet } from "@/parts/sheet";

export const Route = createFileRoute("/people")({ component: People });

const copy = (text: string, done = "已复制") =>
  navigator.clipboard.writeText(text).then(
    () => toast.success(done),
    () => toast.error("复制不了，请长按选中"),
  );
function Secret({ name, value }: { name: string; value: string }) {
  return (
    <div className="flex items-center gap-2 py-2 text-sm">
      <span className="w-10 shrink-0 text-muted-foreground">{name}</span>
      <code className="min-w-0 flex-1 font-mono text-xs break-all">{value}</code>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`复制${name}`}
        onClick={() => void copy(value)}
      >
        <Copy />
      </Button>
    </div>
  );
}

function People() {
  const owner = useOwner();
  const { data } = useQuery({ ...queries.people, enabled: owner });
  const ask = useAsk();
  const [adding, setAdding] = useState<"add_agent" | "invite" | null>(null);
  const [name, setName] = useState("");
  const [made, setMade] = useState<{
    kind: "add_agent" | "invite";
    name: string;
    secret: string;
  } | null>(null);
  if (!data) return <Loading title="用户" back="/settings" />;

  const next = () => {
    const kind = adding!;
    const n = name.trim();
    if (!n) return void toast.error("先写名字");
    setAdding(null);
    ask({
      title: kind === "add_agent" ? `添加 Agent：${n}` : `邀请只读用户：${n}`,
      button: "添加",
      wish: { kind, target: n },
      done: kind === "add_agent" ? "已添加" : "已邀请",
      asked: true,
      then: (r) => {
        setName("");
        if (r.secret) setMade({ kind, name: n, secret: r.secret });
      },
    });
  };
  const line = (
    kind: "remove_agent" | "remove_viewer",
    u: { id: string; name: string; state: string },
    note?: string,
  ) => {
    const there = ["added", "invited", "active"].includes(u.state);
    return (
      <Row
        key={u.id}
        dim={!there}
        face={<Emblem icon={kind === "remove_agent" ? Bot : Eye} />}
        title={u.name}
        under={
          <Parts>
            <span>{label(kind === "remove_agent" ? "agent" : "viewer", u.state)}</span>
            {note && <span>{note}</span>}
          </Parts>
        }
        right={
          there && (
            <Quiet
              label={`移除 ${u.name}`}
              onClick={() =>
                ask({
                  title: `移除 ${u.name}？`,
                  button: "移除",
                  danger: true,
                  wish: { kind, target: u.id },
                  done: "已移除",
                })
              }
            >
              移除
            </Quiet>
          )
        }
      />
    );
  };
  const keys = JSON.stringify(data.owner.keys.map((k) => ({ credential_id: k.id, spki: k.spki })));
  return (
    <Sub title="用户" back="/settings">
      <Label>管理员</Label>
      <Row
        face={<Emblem icon={User} />}
        title="你"
        right={
          <Quiet
            label="复制公钥"
            onClick={() => void copy(keys, "已复制公钥。填到引擎的 OWNER_KEYS，它才认你的签名")}
          >
            <Copy className="size-[1.125rem]" />
          </Quiet>
        }
      />
      {data.agents.length > 0 && <Label>Agent</Label>}
      {data.agents.map((a) => line("remove_agent", a, `提交过 ${a.submitted} 个版本`))}
      {data.viewers.length > 0 && <Label>只读用户</Label>}
      {data.viewers.map((v) => line("remove_viewer", v))}
      <Beside>
        <GlassMenu>
          <GlassMenuTrigger aria-label="添加" className={cn(beside, floats)}>
            <Plus />
          </GlassMenuTrigger>
          <GlassMenuContent align="end" side="top" sideOffset={-60} className="rounded-3xl! p-2!">
            <Item icon={Bot} onSelect={() => setAdding("add_agent")}>
              添加 Agent
            </Item>
            <Item icon={Eye} onSelect={() => setAdding("invite")}>
              邀请只读用户
            </Item>
          </GlassMenuContent>
        </GlassMenu>
      </Beside>
      <Sheet
        open={adding !== null}
        onClose={() => setAdding(null)}
        title={adding === "invite" ? "邀请只读用户" : "添加 Agent"}
        foot={
          <Do signs form="add">
            添加
          </Do>
        }
      >
        <form
          id="add"
          onSubmit={(e) => {
            e.preventDefault();
            next();
          }}
        >
          <Input
            autoFocus
            className="h-11"
            maxLength={40}
            aria-label="名字"
            placeholder={adding === "invite" ? "名字" : "名字，比如 claude"}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </form>
      </Sheet>
      {/* Shown once, so only its own button closes it. */}
      <Sheet
        open={made !== null}
        title={`${made?.name ?? ""} 已添加，下面只显示这一次`}
        foot={<Do onClick={() => setMade(null)}>我已经存好了</Do>}
      >
        {made?.kind === "add_agent" ? (
          <>
            <Secret name="地址" value={`${location.origin}/mcp`} />
            <Secret name="凭证" value={made.secret} />
          </>
        ) : (
          <Secret name="链接" value={`${location.origin}/invite#${made?.secret}`} />
        )}
      </Sheet>
    </Sub>
  );
}
