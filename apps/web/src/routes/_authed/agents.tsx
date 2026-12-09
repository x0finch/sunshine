import { Button } from "@sunshine/ui/components/motion/button";
import { Checkbox } from "@sunshine/ui/components/motion/checkbox";
import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { Field } from "@/components/field";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Entry, Heading, Row, Rows } from "@/components/rows";
import { createAgent, listAgents, renewAgent, revokeAgent } from "@/lib/server/agent-fns";
import type { Identity } from "@/lib/server/agents";

export const Route = createFileRoute("/_authed/agents")({
  loader: () => listAgents(),
  component: Agents,
});

// What each scope lets an agent do is in docs/v2-setup.md.
const SCOPES = [
  { id: "read", label: "Read" },
  { id: "propose", label: "Propose" },
  { id: "trade", label: "Trade" },
];

const DEFAULT_SCOPES = ["read", "propose"];

const day = (iso: string) => iso.slice(0, 10);
const minute = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function stateOf(a: Identity, now: number): string {
  if (a.revokedAt !== null) return "Revoked";
  if (a.expiresAt === null || Date.parse(a.expiresAt) <= now) return "Expired";
  return "Active";
}

/** A token, on screen until the page is left; the server keeps only its hash. */
function Token(props: { name: string; token: string; endpoint: string }) {
  return (
    <section className="flex flex-col gap-4">
      <Heading state="Shown once">{`Token for ${props.name}`}</Heading>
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Fixed while the page is open, so the server's markup and the browser's agree.
  const [now] = useState(() => Date.now());

  const act = async (work: () => Promise<{ name: string; token: string } | null>) => {
    setBusy(true);
    setError(null);
    setIssued(null);
    try {
      setIssued(await work());
      await router.invalidate();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    act(async () => {
      const made = await createAgent({ data: { name, scopes, days: Number(days) } });
      setName("");
      // The next identity starts without trade again; it is ticked on purpose each time.
      setScopes(DEFAULT_SCOPES);
      return { name, token: made.token };
    });

  return (
    <>
      <h1 className="text-lg font-semibold">Agents</h1>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">No agents yet.</p>
      ) : (
        <ul className="flex flex-col gap-12">
          {rows.map((a) => {
            const state = stateOf(a, now);
            return (
              <Entry
                key={a.id}
                name={a.name}
                state={state}
                actions={
                  state === "Revoked" ? undefined : (
                    <>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => ({
                            name: a.name,
                            token: (await renewAgent({ data: a.id })).token,
                          }))
                        }
                      >
                        New token
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            await revokeAgent({ data: a.id });
                            return null;
                          })
                        }
                      >
                        Revoke
                      </Button>
                    </>
                  )
                }
              >
                <Rows>
                  <Row label="Identity" mono>
                    {a.id}
                  </Row>
                  <Row label="Scopes">{a.scopes.join(", ") || "—"}</Row>
                  <Row label={a.revokedAt === null ? "Expires" : "Revoked"}>
                    {day(a.revokedAt ?? a.expiresAt ?? "") || "—"}
                  </Row>
                  <Row label="Last used">
                    {a.lastUsedAt === null ? "Never" : minute(a.lastUsedAt)}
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
      {error && <p className="text-sm text-destructive">{error}</p>}
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h2 className="text-base font-medium">Add an agent</h2>
        <Field label="Name" value={name} onChange={setName} placeholder="research-agent" />
        <Field label="Token lifetime in days" value={days} onChange={setDays} inputMode="numeric" />
        <div className="flex flex-col gap-4">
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
        </div>
        <Button type="submit" disabled={busy || name.trim() === "" || scopes.length === 0}>
          Create and show token
        </Button>
      </form>
    </>
  );
}
