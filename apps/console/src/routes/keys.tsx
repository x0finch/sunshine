import { Button } from "@sunshine/kit/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sunshine/kit/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@sunshine/kit/dropdown-menu";
import { Input } from "@sunshine/kit/input";
import { Mark } from "@sunshine/kit/mark";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Ellipsis } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { accountOf, AddKey } from "@/parts/keys";
import { Empty, Group, Lines, Loading, Meta, Page, seldom, tall } from "@/parts/page";
import { ROLE } from "@/words";

export const Route = createFileRoute("/keys")({ component: Keys });

function Keys() {
  const owner = useOwner();
  const { data } = useQuery({ ...queries.keys, enabled: owner });
  const strategies = useQuery(queries.board).data?.strategies ?? [];
  const ask = useAsk();
  const [naming, setNaming] = useState<{ target: string; name: string } | null>(null);
  const crumbs = [{ text: "密钥" }];
  if (!data) return <Loading crumbs={crumbs} />;
  const venue = (id: string) => data.venues.find((v) => v.id === id)?.name ?? id;
  const accounts = Map.groupBy(data.keys, (k) => `account:${k.venue}:${k.account}`);
  const rename = () => {
    const { target, name } = naming!;
    if (!name.trim()) return void toast.error("先写名字");
    setNaming(null);
    ask({
      title: `改名为“${name.trim()}”？`,
      button: "确定",
      wish: { kind: "rename", target, name: name.trim() },
      done: "已改名",
    });
  };
  return (
    <Page crumbs={crumbs} right={<AddKey />}>
      {[...accounts].map(([id, keys]) => (
        <Group
          key={id}
          title={keys[0]!.account ? `${venue(keys[0]!.venue)} ${accountOf(keys[0]!)}` : "核验中"}
          count={keys.length}
          right={
            keys[0]!.account && (
              <Button
                variant="ghost"
                size="sm"
                className={seldom}
                aria-label={`重命名账户 ${accountOf(keys[0]!)}`}
                onClick={() => setNaming({ target: id, name: keys[0]!.account_name })}
              >
                重命名
              </Button>
            )
          }
        >
          {keys.map((k) => {
            const users = strategies.filter((s) => s.keys[k.role] === k.id).map((s) => s.name);
            return (
              <div key={k.id} className={cn(tall, "hover:bg-transparent")}>
                <Mark state={k.state} />
                <Lines title={k.name} under={users.join("、")} />
                <Meta>{ROLE[k.role]}</Meta>
                <span className="ml-auto flex shrink-0 items-center gap-3">
                  <Meta className="hidden max-w-80 truncate md:inline">{users.join("、")}</Meta>
                  <Meta className={cn(k.state === "dead" && "text-destructive")}>
                    {label("exchange_key", k.state)}
                  </Meta>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className={seldom}
                          aria-label={`管理 ${k.name}`}
                        />
                      }
                    >
                      <Ellipsis />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuGroup>
                        <DropdownMenuItem onClick={() => setNaming({ target: k.id, name: k.name })}>
                          重命名
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          variant="destructive"
                          onClick={() =>
                            ask({
                              title: `移除“${k.name}”？`,
                              text: "移除后要用就得重新添加。",
                              button: "移除",
                              danger: true,
                              wish: { kind: "remove_key", target: k.id },
                              done: "已移除",
                            })
                          }
                        >
                          移除
                        </DropdownMenuItem>
                      </DropdownMenuGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </span>
              </div>
            );
          })}
        </Group>
      ))}
      {!data.keys.length && <Empty>还没有密钥</Empty>}
      <Dialog open={naming !== null} onOpenChange={(o) => !o && setNaming(null)}>
        {naming && (
          <DialogContent>
            <DialogHeader>
              <DialogTitle>重命名</DialogTitle>
            </DialogHeader>
            <form
              id="name-it"
              onSubmit={(e) => {
                e.preventDefault();
                rename();
              }}
            >
              <Input
                autoFocus
                maxLength={40}
                aria-label="名字"
                value={naming.name}
                onChange={(e) => setNaming({ ...naming, name: e.target.value })}
              />
            </form>
            <DialogFooter>
              <Button variant="outline" onClick={() => setNaming(null)}>
                取消
              </Button>
              <Button type="submit" form="name-it">
                下一步
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </Page>
  );
}
