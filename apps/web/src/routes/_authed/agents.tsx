import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Checkbox } from "@sunshine/ui/components/motion/checkbox";
import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { Plus } from "@sunshine/ui/icons";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Badge, type Tone } from "@/components/badge";
import { Parts } from "@/components/parts";
import { Dialog, DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { Empty, PageHead } from "@/components/page";
import { MenuItem, MenuSeparator, RowMenu } from "@/components/row-menu";
import { Row, Rows } from "@/components/rows";
import { ABOVE, Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { ago } from "@/lib/ago";
import { createAgent, listAgents, renewAgent, revokeAgent } from "@/lib/server/agent-fns";
import type { Identity } from "@/lib/server/agents";
import { useAction } from "@/lib/use-action";
import { useClock } from "@/lib/use-clock";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/agents")({
  loader: () => listAgents(),
  head,
  component: Agents,
});

// read: its own strategies, versions and order outcomes. propose: submit code and manifests and
// ask for enabling. trade: order requests for an approved remote strategy.
const SCOPES = [
  { id: "read", label: "读取" },
  { id: "propose", label: "提交" },
  { id: "trade", label: "下单" },
];

const DEFAULT_SCOPES = ["read", "propose"];

const day = (iso: string) => iso.slice(0, 10);

// A scope this page has no word for is shown as written.
const scopeWords = (scopes: string[]) =>
  scopes.map((id) => SCOPES.find((s) => s.id === id)?.label ?? id).join(" / ") || "—";

function stateOf(a: Identity, now: number): [string, Tone] {
  if (a.revokedAt !== null) return ["已吊销", "neutral"];
  if (a.expiresAt === null || Date.parse(a.expiresAt) <= now) return ["已到期", "warning"];
  return ["有效", "success"];
}

const until = (a: Identity) => (a.expiresAt === null ? "—" : day(a.expiresAt));

/** What the dialog shows. */
type Open =
  | { view: "create" }
  | { view: "renew"; a: Identity }
  | { view: "revoke"; a: Identity }
  | { view: "token"; name: string; token: string };

/** A token, on screen until the dialog closes; the server keeps only its hash. */
function TokenView(props: { name: string; token: string; onDone: () => void }) {
  const endpoint = `${location.origin}/api/mcp`;
  return (
    <DialogView
      title={`${props.name} 的令牌`}
      badge={<Badge tone="warning">仅显示一次</Badge>}
      actions={<Button onClick={props.onDone}>完成</Button>}
    >
      <div className="flex flex-col gap-4">
        {[
          ["令牌", props.token],
          ["MCP 地址", endpoint],
        ].map(([label, value], i) => (
          <div key={label} className="flex flex-col gap-2">
            <span className="text-sm text-muted-foreground">{label}</span>
            <div className="flex items-start justify-between gap-3">
              <p
                className="min-w-0 font-mono text-sm break-all"
                data-testid={i === 0 ? "token" : undefined}
              >
                {value}
              </p>
              <CopyButton value={value} />
            </div>
          </div>
        ))}
      </div>
    </DialogView>
  );
}

function Agents() {
  const rows = Route.useLoaderData();
  const router = useRouter();
  const [open, setOpen] = useState<Open | null>(null);
  const [name, setName] = useState("");
  const [days, setDays] = useState("30");
  const [scopes, setScopes] = useState(DEFAULT_SCOPES);
  const action = useAction();
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const now = useClock();

  const close = () => {
    action.dismiss();
    setOpen(null);
  };

  const create = () =>
    action.run(
      "create",
      async () => {
        const made = await createAgent({ data: { name, scopes, days: Number(days) } });
        setOpen({ view: "token", name, token: made.token });
        setName("");
        // The next identity starts without trade again; it is ticked on purpose each time.
        setScopes(DEFAULT_SCOPES);
        await router.invalidate();
      },
      "sending",
    );

  const renew = (a: Identity) =>
    action.run(
      `renew:${a.id}`,
      async () => {
        const { token } = await renewAgent({ data: a.id });
        setOpen({ view: "token", name: a.name, token });
        await router.invalidate();
      },
      "sending",
    );

  const revoke = (a: Identity) =>
    action.run(
      `revoke:${a.id}`,
      async () => {
        await revokeAgent({ data: a.id });
        setOpen(null);
        await router.invalidate();
      },
      "sending",
    );

  const facts = (a: Identity) => (
    <Rows narrow>
      <Row label="Agent ID" mono>
        {a.id}
      </Row>
      <Row label="权限">{scopeWords(a.scopes)}</Row>
      <Row label="到期">{until(a)}</Row>
    </Rows>
  );

  return (
    <>
      <PageHead
        title="Agents"
        action={
          <Button onClick={() => setOpen({ view: "create" })}>
            <Plus />
            新建 Agent
          </Button>
        }
      />
      {rows.length === 0 ? (
        <Empty>暂无 Agent</Empty>
      ) : (
        <Table
          label="Agents"
          cols="minmax(0,1fr) minmax(0,1.2fr) 7rem 6rem 6rem 4.5rem 2rem"
          head={["名称", "Agent ID", "权限", "到期", "最近使用", "状态", ""]}
          phoneCols="minmax(0,1fr) auto auto"
        >
          {rows.map((a) => {
            const [state, tone] = stateOf(a, now);
            return (
              <Tr key={a.id}>
                <Td className={PHONE.title}>
                  <span className="truncate font-medium max-lg:text-base">{a.name}</span>
                </Td>
                <Td className={PHONE.hidden}>
                  <Muted mono>
                    <span title={a.id}>{a.id}</span>
                  </Muted>
                </Td>
                <Td className={PHONE.hidden}>
                  <Muted>{scopeWords(a.scopes)}</Muted>
                </Td>
                <Td className={PHONE.hidden}>
                  <Muted className="tabular-nums">{until(a)}</Muted>
                </Td>
                <Td className={PHONE.hidden}>
                  <Muted>
                    <span suppressHydrationWarning>
                      {a.lastUsedAt === null ? "从未" : ago(a.lastUsedAt, now)}
                    </span>
                  </Muted>
                </Td>
                <Td className={`${PHONE.meta} ${PHONE.only}`}>
                  <Muted>
                    <Parts>{[scopeWords(a.scopes), until(a)]}</Parts>
                  </Muted>
                </Td>
                <Td className={PHONE.side}>
                  <Badge tone={tone}>{state}</Badge>
                </Td>
                <Td className={`${PHONE.end} ${ABOVE} justify-end`}>
                  {a.revokedAt === null && (
                    <RowMenu label={`${a.name} 的操作`}>
                      <MenuItem onSelect={() => setOpen({ view: "renew", a })}>换发令牌</MenuItem>
                      <MenuSeparator />
                      <MenuItem tone="destructive" onSelect={() => setOpen({ view: "revoke", a })}>
                        吊销
                      </MenuItem>
                    </RowMenu>
                  )}
                </Td>
              </Tr>
            );
          })}
        </Table>
      )}

      <Dialog view={open?.view ?? null} onClose={close} busy={action.busy}>
        {open?.view === "create" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <DialogView
              title="新建 Agent"
              error={action.errorOf("create")}
              actions={
                <>
                  <Button type="button" variant="ghost" disabled={action.busy} onClick={close}>
                    取消
                  </Button>
                  <StatefulButton
                    type="submit"
                    {...action.button("create")}
                    disabled={action.busy || name.trim() === "" || scopes.length === 0}
                  >
                    创建并显示令牌
                  </StatefulButton>
                </>
              }
            >
              <div className="flex flex-col gap-4">
                <Field label="名称" value={name} onChange={setName} placeholder="research-agent" />
                <Field label="令牌有效天数" value={days} onChange={setDays} inputMode="numeric" />
                <fieldset className="flex flex-col gap-3">
                  <legend className="pb-3 text-sm font-medium">权限</legend>
                  {SCOPES.map((s) => (
                    <Checkbox
                      key={s.id}
                      label={s.label}
                      checked={scopes.includes(s.id)}
                      onCheckedChange={(on) =>
                        setScopes(on ? [...scopes, s.id] : scopes.filter((x) => x !== s.id))
                      }
                    />
                  ))}
                </fieldset>
              </div>
            </DialogView>
          </form>
        )}
        {open?.view === "renew" && (
          <DialogView
            title={`换发 ${open.a.name} 的令牌`}
            error={action.errorOf(`renew:${open.a.id}`)}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={close}>
                  取消
                </Button>
                <StatefulButton
                  {...action.button(`renew:${open.a.id}`)}
                  onClick={() => void renew(open.a)}
                >
                  换发令牌
                </StatefulButton>
              </>
            }
          >
            {facts(open.a)}
          </DialogView>
        )}
        {open?.view === "revoke" && (
          <DialogView
            title={`吊销 ${open.a.name}`}
            error={action.errorOf(`revoke:${open.a.id}`)}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={close}>
                  取消
                </Button>
                <StatefulButton
                  variant="destructive"
                  {...action.button(`revoke:${open.a.id}`)}
                  onClick={() => void revoke(open.a)}
                >
                  吊销
                </StatefulButton>
              </>
            }
          >
            {facts(open.a)}
          </DialogView>
        )}
        {open?.view === "token" && <TokenView name={open.name} token={open.token} onDone={close} />}
      </Dialog>
    </>
  );
}
