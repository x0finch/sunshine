import { StatefulButton } from "@sunshine/ui/components/motion/button";
import { Checkbox } from "@sunshine/ui/components/motion/checkbox";
import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { Field } from "@/components/field";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Entry, Row, Rows, Title } from "@/components/rows";
import { createAgent, listAgents, renewAgent, revokeAgent } from "@/lib/server/agent-fns";
import type { Identity } from "@/lib/server/agents";
import { useAction } from "@/lib/use-action";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/agents")({
  loader: () => listAgents(),
  head,
  component: Agents,
});

// What each scope lets an agent do is in docs/v2-setup.md.
const SCOPES = [
  { id: "read", label: "读取" },
  { id: "propose", label: "提交" },
  { id: "trade", label: "下单" },
];

const DEFAULT_SCOPES = ["read", "propose"];

const day = (iso: string) => iso.slice(0, 10);
const minute = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

// A scope this page has no word for is shown as written.
const scopeWords = (scopes: string[]) =>
  scopes.map((id) => SCOPES.find((s) => s.id === id)?.label ?? id).join(" / ") || "—";

function stateOf(a: Identity, now: number): string {
  if (a.revokedAt !== null) return "已吊销";
  if (a.expiresAt === null || Date.parse(a.expiresAt) <= now) return "已到期";
  return "有效";
}

/** A token, on screen until the page is left; the server keeps only its hash. */
function Token(props: { name: string; token: string; endpoint: string }) {
  return (
    <section className="flex flex-col gap-4">
      <Title state="仅显示一次">{`${props.name} 的令牌`}</Title>
      {[props.token, props.endpoint].map((value, i) => (
        <div key={value} className="flex items-start justify-between gap-4">
          <p className="font-mono text-sm break-all" data-testid={i === 0 ? "token" : undefined}>
            {value}
          </p>
          <CopyButton value={value} />
        </div>
      ))}
    </section>
  );
}

function Agents() {
  const rows = Route.useLoaderData();
  const router = useRouter();
  const [name, setName] = useState("");
  const [days, setDays] = useState("30");
  const [scopes, setScopes] = useState(DEFAULT_SCOPES);
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const action = useAction();
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.now());

  const act = (key: string, work: () => Promise<{ name: string; token: string } | null>) =>
    action.run(
      key,
      async () => {
        setIssued(null);
        setIssued(await work());
        await router.invalidate();
      },
      "sending",
    );

  const create = () =>
    act("create", async () => {
      const made = await createAgent({ data: { name, scopes, days: Number(days) } });
      setName("");
      // The next identity starts without trade again; it is ticked on purpose each time.
      setScopes(DEFAULT_SCOPES);
      return { name, token: made.token };
    });

  return (
    <>
      <Title as="h1">Agents</Title>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">暂无 Agent</p>
      ) : (
        <ul className="flex flex-col gap-12">
          {rows.map((a) => {
            return (
              <Entry
                key={a.id}
                name={a.name}
                state={stateOf(a, now)}
                busy={action.active(`renew:${a.id}`) || action.active(`revoke:${a.id}`)}
                actions={
                  a.revokedAt !== null ? undefined : (
                    <>
                      <StatefulButton
                        variant="secondary"
                        {...action.button(`renew:${a.id}`)}
                        onClick={() =>
                          void act(`renew:${a.id}`, async () => ({
                            name: a.name,
                            token: (await renewAgent({ data: a.id })).token,
                          }))
                        }
                      >
                        换发令牌
                      </StatefulButton>
                      <StatefulButton
                        variant="secondary"
                        {...action.button(`revoke:${a.id}`)}
                        onClick={() =>
                          void act(`revoke:${a.id}`, async () => {
                            await revokeAgent({ data: a.id });
                            return null;
                          })
                        }
                      >
                        吊销
                      </StatefulButton>
                    </>
                  )
                }
              >
                <Rows>
                  <Row label="Agent ID" mono>
                    {a.id}
                  </Row>
                  <Row label="权限">{scopeWords(a.scopes)}</Row>
                  <Row label={a.revokedAt === null ? "到期" : "吊销于"}>
                    {day(a.revokedAt ?? a.expiresAt ?? "") || "—"}
                  </Row>
                  <Row label="最近使用">
                    {a.lastUsedAt === null ? "从未" : minute(a.lastUsedAt)}
                  </Row>
                </Rows>
              </Entry>
            );
          })}
        </ul>
      )}
      {issued && (
        <Token name={issued.name} token={issued.token} endpoint={`${location.origin}/api/mcp`} />
      )}
      {action.error && <p className="text-sm text-destructive">{action.error}</p>}
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Title>添加 Agent</Title>
        <Field label="名称" value={name} onChange={setName} placeholder="research-agent" />
        <Field label="令牌有效天数" value={days} onChange={setDays} inputMode="numeric" />
        <fieldset className="flex flex-col gap-4">
          <legend className="pb-4 text-sm font-medium">权限</legend>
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
        <StatefulButton
          type="submit"
          {...action.button("create")}
          disabled={action.busy || name.trim() === "" || scopes.length === 0}
        >
          创建并显示令牌
        </StatefulButton>
      </form>
    </>
  );
}
