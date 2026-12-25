import { Input } from "@sunshine/kit/input";
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import type { KeyRecord } from "@sunshine/shared/records";
import { venueName } from "@sunshine/venues/request";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Eye, FingerprintPattern, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { queries, useOwner } from "@/api";
import { useAsk } from "@/parts/confirm";
import { Glass, floats } from "@/parts/glass";
import { accountOf } from "@/parts/keys";
import { Aside, Do, Sheet, Sheets } from "@/parts/sheet";
import { AddKey } from "@/sign/add-key";
import { UseKey } from "@/sign/use-key";
import {
  Beside,
  beside,
  Emblem,
  Empty,
  Facts,
  Item,
  Label,
  Loading,
  More,
  Parts,
  Row,
  Sub,
} from "@/parts/frame";
import { ROLE, USE_OF, type Role } from "@/words";

export const Route = createFileRoute("/keys")({
  validateSearch: z.object({
    add: z.enum(["read", "trade"]).optional().catch(undefined),
    use: z.string().optional().catch(undefined),
  }),
  component: Keys,
});

function Keys() {
  const { add, use } = Route.useSearch();
  const go = Route.useNavigate();
  const adding = (add: Role | undefined) => void go({ search: { add }, replace: true });
  const using = (use: string | undefined) => void go({ search: { use }, replace: true });
  const owner = useOwner();
  const { data } = useQuery({ ...queries.keys, enabled: owner });
  const strategies = useQuery(queries.board).data?.strategies ?? [];
  const ask = useAsk();
  const [open, setOpen] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ target: string; name: string } | null>(null);
  // There before the keys are, so that the bar beside it keeps its width.
  const plus = (
    <Beside>
      <button
        type="button"
        aria-label="添加密钥"
        data-glass-host=""
        disabled={!data}
        onClick={() => adding("read")}
        className={cn(beside, floats, "disabled:text-dim!")}
      >
        <Glass />
        <Plus />
      </button>
    </Beside>
  );
  if (!data)
    return (
      <Loading title="密钥" back="/settings">
        {plus}
      </Loading>
    );
  const accounts = Map.groupBy(data.keys, (k) => `account:${k.venue}:${k.account}`);
  const rename = () => {
    const { target, name } = naming!;
    if (!name.trim()) return void toast.error("先写名字");
    setNaming(null);
    ask({
      title: "重命名",
      button: "保存",
      wish: { kind: "rename", target, name: name.trim() },
      done: `${name.trim()} 已改名`,
      asked: true,
    });
  };
  const usersOf = (k: KeyRecord) =>
    strategies.filter((s) => s.keys[k.role] === k.id).map((s) => s.name);
  const nameOf = (k: KeyRecord) => k.name || "新密钥";
  const shown = data.keys.find((k) => k.id === open);
  const used = data.keys.find((k) => k.id === use && k.role === "trade" && k.state === "usable");
  const idle = (k: KeyRecord) => k.state === "usable" && k.use === "idle";
  return (
    <Sub title="密钥" back="/settings">
      {[...accounts].map(([id, keys]) => {
        const [first] = keys;
        const title = `${venueName(first!.venue)} ${accountOf(first!)}`;
        return (
          <section key={id}>
            <Label
              right={
                first!.account && (
                  <More label={`管理 ${title}`} small>
                    <Item
                      icon={Pencil}
                      onSelect={() => setNaming({ target: id, name: first!.account_name })}
                    >
                      重命名
                    </Item>
                    <Item
                      icon={Trash2}
                      danger
                      onSelect={() =>
                        ask({
                          title: `删除 ${title} 的 ${keys.length} 把密钥？`,
                          button: "全部删除",
                          danger: true,
                          wish: { kind: "remove_key", target: id },
                          done: `${title} 的密钥已删除`,
                        })
                      }
                    >
                      全部删除
                    </Item>
                  </More>
                )
              }
            >
              {first!.account ? title : "检查中"}
            </Label>
            {keys.map((k) => {
              const users = usersOf(k).length;
              return (
                <Row
                  key={k.id}
                  onClick={() => setOpen(k.id)}
                  face={<Emblem icon={k.role === "trade" ? FingerprintPattern : Eye} />}
                  title={nameOf(k)}
                  under={
                    <Parts>
                      <span>{ROLE[k.role]}</span>
                      {k.state !== "usable" && (
                        <span className={k.state === "dead" ? "text-destructive" : ""}>
                          {label("exchange_key", k.state)}
                        </span>
                      )}
                      {idle(k) && <span className="text-warning">{label("key_use", "idle")}</span>}
                      <span>{users ? `${users} 个策略在用` : "没有策略在用"}</span>
                    </Parts>
                  }
                />
              );
            })}
          </section>
        );
      })}
      <Sheet
        open={shown !== undefined}
        onClose={() => setOpen(null)}
        title={shown ? nameOf(shown) : ""}
        foot={
          shown &&
          idle(shown) && (
            <Do
              onClick={() => {
                setOpen(null);
                using(shown.id);
              }}
            >
              用一次
            </Do>
          )
        }
        beside={
          shown &&
          shown.state !== "checking" && (
            <>
              <Aside
                icon={Pencil}
                label="重命名"
                onClick={() => {
                  setOpen(null);
                  setNaming({ target: shown.id, name: shown.name });
                }}
              />
              <Aside
                icon={Trash2}
                label="删除"
                danger
                onClick={() => {
                  setOpen(null);
                  ask({
                    title: `删除“${nameOf(shown)}”？`,
                    button: "删除",
                    danger: true,
                    wish: { kind: "remove_key", target: shown.id },
                    done: `密钥“${nameOf(shown)}” 已删除`,
                  });
                }}
              />
            </>
          )
        }
      >
        {shown && (
          <div className="-mx-5 -mt-4">
            <Facts
              list={[
                ["用途", USE_OF[shown.role]],
                ["账户", shown.account],
                [
                  "状态",
                  `${label("exchange_key", shown.state)}${shown.reason ? `，${shown.reason}` : ""}`,
                ],
                ...(idle(shown)
                  ? [
                      [
                        "提醒",
                        `太久没用，${venueName(shown.venue)} 快要停用它，点“用一次”就能继续用`,
                      ] as [string, string],
                    ]
                  : []),
                ["在用它的", usersOf(shown).join("、") || "没有"],
              ]}
            />
          </div>
        )}
      </Sheet>
      {!data.keys.length && <Empty>还没有密钥</Empty>}
      {plus}
      <Sheets>
        {add && <AddKey library={data} role={add} onClose={() => adding(undefined)} />}
        {used && <UseKey of={used} engine={data.seal_key} onClose={() => using(undefined)} />}
      </Sheets>
      <Sheet
        open={naming !== null}
        onClose={() => setNaming(null)}
        title="重命名"
        foot={<Do form="name-it">保存</Do>}
      >
        <form
          id="name-it"
          onSubmit={(e) => {
            e.preventDefault();
            rename();
          }}
        >
          <Input
            autoFocus
            className="h-11"
            maxLength={40}
            aria-label="名字"
            value={naming?.name ?? ""}
            onChange={(e) => naming && setNaming({ ...naming, name: e.target.value })}
          />
        </form>
      </Sheet>
    </Sub>
  );
}
