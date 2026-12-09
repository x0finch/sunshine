import { Button } from "@sunshine/ui/components/motion/button";
import { Checkbox } from "@sunshine/ui/components/motion/checkbox";
import { CopyButton } from "@sunshine/ui/components/motion/copy-button";
import { Input } from "@sunshine/ui/components/motion/input";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { createAgent, listAgents, renewAgent, revokeAgent } from "@/lib/server/agent-fns";
import type { Identity } from "@/lib/server/agents";

export const Route = createFileRoute("/_authed/agents")({
  loader: () => listAgents(),
  component: Agents,
});

const SCOPES = [
  { id: "read", label: "Read", description: "Its own strategies, versions and order outcomes" },
  { id: "propose", label: "Propose", description: "Submit code and manifests, ask for enabling" },
  {
    id: "trade",
    label: "Trade",
    description: "Send order requests for an approved remote strategy",
  },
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
      <h2 className="text-base font-medium">{`Token for ${props.name}`}</h2>
      <div className="flex items-start justify-between gap-4">
        <p className="font-mono text-sm break-all" data-testid="token">
          {props.token}
        </p>
        <CopyButton value={props.token} />
      </div>
      <p className="text-sm text-muted-foreground">
        Shown once. The agent sends it as a bearer token to the address below.
      </p>
      <div className="flex items-start justify-between gap-4">
        <p className="font-mono text-sm break-all">{props.endpoint}</p>
        <CopyButton value={props.endpoint} />
      </div>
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
      <h1 className="text-[18px] font-semibold">Agents</h1>
      <p className="text-sm text-muted-foreground">
        An agent connects over MCP with a token made here. It can propose and ask; whatever it sends
        still waits for your passkey.
      </p>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">No agents yet.</p>
      ) : (
        <ul className="flex flex-col gap-8">
          {rows.map((a) => {
            const state = stateOf(a, now);
            return (
              <li key={a.id} className="group flex flex-col gap-2">
                <div className="flex items-baseline justify-between gap-4">
                  <span className="text-base font-medium">{a.name}</span>
                  <span className="text-sm text-muted-foreground">{state}</span>
                </div>
                <dl className="grid grid-cols-[max-content_1fr] items-baseline gap-x-8 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Identity</dt>
                  <dd className="font-mono text-xs">{a.id}</dd>
                  <dt className="text-muted-foreground">Scopes</dt>
                  <dd>{a.scopes.join(", ") || "—"}</dd>
                  <dt className="text-muted-foreground">
                    {a.revokedAt === null ? "Expires" : "Revoked"}
                  </dt>
                  <dd>{day(a.revokedAt ?? a.expiresAt ?? "") || "—"}</dd>
                  <dt className="text-muted-foreground">Last used</dt>
                  <dd>{a.lastUsedAt === null ? "Never" : minute(a.lastUsedAt)}</dd>
                </dl>
                {state !== "Revoked" && (
                  // Secondary actions wait for the pointer or the keyboard; a touch screen
                  // has neither, so there they stay in view.
                  <div className="flex gap-3 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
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
                  </div>
                )}
              </li>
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
        <Input label="Name" value={name} onChange={setName} placeholder="research-agent" />
        <Input label="Token lifetime in days" value={days} onChange={setDays} inputMode="numeric" />
        <div className="flex flex-col gap-3">
          {SCOPES.map((s) => (
            <Checkbox
              key={s.id}
              label={s.label}
              description={s.description}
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
