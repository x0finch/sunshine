import { Button } from "@sunshine/ui/components/motion/button";
import { Input } from "@sunshine/ui/components/motion/input";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { assertOver } from "@/lib/passkey-assert";
import { buildRegistration, type StrategyRow } from "@/lib/registration";
import { listStrategies, saveStrategy, submitRegistration, type Json } from "@/lib/server/engine";

export const Route = createFileRoute("/_authed/strategies")({
  loader: async () => (await listStrategies()) as unknown as StrategyRow[],
  component: Strategies,
});

const HOST = "arb.runtime.host:OptionSellerHost";

function stateOf(s: StrategyRow): string {
  if (s.itemPublicKey === null) return "Preparing item key";
  if (s.running) return "Live";
  if (s.enabled) return "Changed since approval: stopped until approved again";
  return "Off";
}

function Editor(props: { onSaved: () => void }) {
  const [id, setId] = useState("");
  const [subaccount, setSubaccount] = useState("");
  const [settings, setSettings] = useState("strategy.sma_strike.yaml");
  const [risk, setRisk] = useState("risk.yaml");
  const [strikes, setStrikes] = useState("3");
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    try {
      await saveStrategy({
        data: {
          id,
          subaccount,
          strategy_path: HOST,
          config: {
            strategy_id: id,
            use_hyphens_in_client_order_ids: false,
            settings_file: settings,
            risk_file: risk,
            watch_strikes_per_side: Number(strikes),
          },
        },
      });
      props.onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  };
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2 className="text-base font-medium">Add or change a strategy</h2>
      <p className="text-sm text-muted-foreground">
        Settings and risk caps are reviewed files in the release; here you pick which ones. A change
        to a live strategy stops it until you approve the new configuration.
      </p>
      <Input label="Strategy id" value={id} onChange={setId} placeholder="SmaStrike-002" />
      <Input label="Subaccount" value={subaccount} onChange={setSubaccount} />
      <Input label="Settings file" value={settings} onChange={setSettings} />
      <Input label="Risk file" value={risk} onChange={setRisk} />
      <Input label="Strikes watched per side" value={strikes} onChange={setStrikes} />
      <Button type="submit" disabled={id === "" || subaccount === ""}>
        Save
      </Button>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </form>
  );
}

function Strategies() {
  const rows = Route.useLoaderData();
  const router = useRouter();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const decide = async (s: StrategyRow, action: "enable" | "disable") => {
    setBusy(true);
    setStatus(null);
    try {
      const registration = await buildRegistration(s, action);
      const assertion = await assertOver(registration.id);
      await submitRegistration({
        data: {
          registration: registration as unknown as { [key: string]: Json },
          assertion,
        },
      });
      setStatus({
        ok: true,
        text: `Sent as ${registration.id.slice(0, 12)}. The signer and the supervisor each verify it.`,
      });
      await router.invalidate();
    } catch (e) {
      setStatus({ ok: false, text: e instanceof Error ? e.message : "Failed" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1 className="text-[18px] font-semibold">Strategies</h1>
      <p className="text-sm text-muted-foreground">
        Putting a strategy live registers its item key with the signer and starts its process;
        taking it off cancels its open orders and stops it. Open positions stay as they are. Each
        needs your passkey. Nothing is redeployed.
      </p>
      {rows.length === 0 ? (
        <p className="text-muted-foreground">No strategies yet.</p>
      ) : (
        <ul className="flex flex-col gap-6">
          {rows.map((s) => (
            <li key={s.id} className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-4">
                <span className="text-base font-medium">{s.id}</span>
                <span className="text-sm text-muted-foreground">{stateOf(s)}</span>
              </div>
              <dl className="grid grid-cols-[max-content_1fr] gap-x-8 gap-y-1 text-sm">
                <dt className="text-muted-foreground">Subaccount</dt>
                <dd>{s.subaccount}</dd>
                <dt className="text-muted-foreground">Settings</dt>
                <dd>{String(s.config.settings_file)}</dd>
                <dt className="text-muted-foreground">Risk caps</dt>
                <dd>{String(s.config.risk_file)}</dd>
                <dt className="text-muted-foreground">Item key</dt>
                <dd className="font-mono text-xs">{s.itemPublicKey ?? "—"}</dd>
                <dt className="text-muted-foreground">Configuration</dt>
                <dd className="font-mono text-xs">{s.configHash}</dd>
              </dl>
              <div className="flex gap-3">
                <Button
                  disabled={busy || s.running || s.itemPublicKey === null}
                  onClick={() => void decide(s, "enable")}
                >
                  Put live with passkey
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy || !s.enabled || s.itemPublicKey === null}
                  onClick={() => void decide(s, "disable")}
                >
                  Take off with passkey
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {status && (
        <p className={status.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {status.text}
        </p>
      )}
      <Editor onSaved={() => void router.invalidate()} />
    </>
  );
}
