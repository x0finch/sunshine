import { Button } from "@sunshine/kit/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sunshine/kit/dialog";
import { Input } from "@sunshine/kit/input";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { Empty, Group, Loading, Meta, Page, row, seldom, Section } from "@/parts/page";

export const Route = createFileRoute("/people")({ component: People });

const still = cn(row, "hover:bg-transparent");
const copy = (text: string) =>
  navigator.clipboard.writeText(text).then(
    () => toast.success("已复制"),
    () => toast.error("复制不了，请长按选中"),
  );
function Secret({ name, value, alone }: { name: string; value: string; alone?: boolean }) {
  return (
    <div className="flex items-center gap-2 py-2 text-sm">
      {!alone && <span className="w-10 shrink-0 text-muted-foreground">{name}</span>}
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
  const crumbs = [{ text: "用户" }];
  if (!data) return <Loading crumbs={crumbs} />;

  const add = () => {
    const kind = adding!;
    const n = name.trim();
    if (!n) return void toast.error("先写名字");
    setAdding(null);
    ask({
      title: kind === "add_agent" ? `添加 Agent：${n}？` : `邀请只读用户：${n}？`,
      text:
        kind === "add_agent"
          ? "它能看数据、提交策略和交易所包，不能批准、签名或发指令。"
          : "对方只能看，不能做任何操作。",
      button: "确定",
      wish: { kind, target: n },
      done: kind === "add_agent" ? "已添加" : "已邀请",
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
  ) => (
    <div key={u.id} className={still}>
      <Mark state={u.state} />
      <span className="min-w-0 truncate font-medium">{u.name}</span>
      <Meta>{label(kind === "remove_agent" ? "agent" : "viewer", u.state)}</Meta>
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {note && <Meta>{note}</Meta>}
        {["added", "invited", "active"].includes(u.state) && (
          <Button
            variant="ghost"
            size="sm"
            className={seldom}
            aria-label={`移除 ${u.name}`}
            onClick={() =>
              ask({
                title: `移除 ${u.name}？`,
                text:
                  kind === "remove_agent"
                    ? "它的凭证马上失效。已提交、还没审核的版本会留着。"
                    : "对方马上不能再查看。",
                button: "移除",
                danger: true,
                wish: { kind, target: u.id },
                done: "已移除",
              })
            }
          >
            移除
          </Button>
        )}
      </span>
    </div>
  );
  const button = (kind: "add_agent" | "invite", text: string) => (
    <Button variant="ghost" size="sm" onClick={() => setAdding(kind)}>
      {text}
    </Button>
  );
  const active = (list: { state: string }[]) =>
    list.filter((x) => ["added", "invited", "active"].includes(x.state)).length;
  const keys = JSON.stringify(data.owner.keys.map((k) => ({ credential_id: k.id, spki: k.spki })));
  return (
    <Page crumbs={crumbs}>
      <Group title="管理员" count={1}>
        <div className={still}>
          <Mark state="active" />
          <span className="font-medium">你</span>
        </div>
      </Group>
      <Group title="Agent" count={active(data.agents)} always right={button("add_agent", "添加")}>
        {data.agents.map((a) => line("remove_agent", a, `提交过 ${a.submitted} 个版本`))}
        {!data.agents.length && <Empty>还没有 Agent</Empty>}
      </Group>
      <Group title="只读用户" count={active(data.viewers)} always right={button("invite", "邀请")}>
        {data.viewers.map((v) => line("remove_viewer", v))}
        {!data.viewers.length && <Empty>还没有只读用户</Empty>}
      </Group>
      <div className="px-4 py-6 md:px-6">
        <Section title="引擎认管理员用的公钥（OWNER_KEYS）">
          <div className="max-w-2xl">
            <Secret name="公钥" value={keys} alone />
          </div>
        </Section>
      </div>

      <Dialog open={adding !== null} onOpenChange={(o) => !o && setAdding(null)}>
        {adding && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{adding === "add_agent" ? "添加 Agent" : "邀请只读用户"}</DialogTitle>
            </DialogHeader>
            <form
              id="add"
              onSubmit={(e) => {
                e.preventDefault();
                add();
              }}
            >
              <Input
                id="name"
                autoFocus
                maxLength={40}
                aria-label="名字"
                placeholder={adding === "add_agent" ? "名字，比如 claude" : "名字"}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </form>
            <DialogFooter>
              <Button variant="outline" onClick={() => setAdding(null)}>
                取消
              </Button>
              <Button type="submit" form="add">
                下一步
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {/* Shown once, so only its own button closes it. */}
      <Dialog open={made !== null}>
        {made && (
          <DialogContent showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{made.name} 已添加</DialogTitle>
              <DialogDescription>
                {made.kind === "add_agent"
                  ? "要在 7 天内连上，凭证只显示这一次。"
                  : "7 天内有效，链接只显示这一次。"}
              </DialogDescription>
            </DialogHeader>
            <div>
              {made.kind === "add_agent" ? (
                <>
                  <Secret name="地址" value={`${location.origin}/mcp`} />
                  <Secret name="凭证" value={made.secret} />
                </>
              ) : (
                <Secret name="链接" value={`${location.origin}/invite#${made.secret}`} />
              )}
            </div>
            <DialogFooter>
              <Button onClick={() => setMade(null)}>我已经存好了</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Page>
  );
}
