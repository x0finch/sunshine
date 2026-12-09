import { buttonVariants } from "@sunshine/ui/components/motion/button";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { enableRow, type EnableRow } from "@/lib/enable-row";
import { MODE } from "@/lib/manifest";
import { pendingRow } from "@/lib/pending-row";
import { listEnableRequests, listPending } from "@/lib/server/engine";

export const Route = createFileRoute("/_authed/")({
  loader: async () => {
    const [items, requests] = await Promise.all([listPending(), listEnableRequests()]);
    return { items, requests };
  },
  component: Pending,
});

const NAV = [
  ["/strategies", "Strategies"],
  ["/keys", "Keys"],
  ["/agents", "Agents"],
  ["/passkey", "Passkey"],
] as const;

// beUI's ghost button as a link; narrower than a button so four fit a phone's width.
const PILL = buttonVariants({ variant: "ghost", className: "px-3" });

function EnableRequests() {
  const { requests } = Route.useLoaderData();
  // Hashed in the browser; until then no code is shown.
  const [rows, setRows] = useState<EnableRow[] | null>(null);
  useEffect(() => {
    void Promise.all(requests.map(enableRow)).then(setRows);
  }, [requests]);
  if (requests.length === 0) return null;
  return (
    <section className="flex flex-col gap-6 border-t border-border pt-12">
      <h2 className="text-base font-medium">Strategies agents ask to enable</h2>
      <ul className="flex flex-col gap-6">
        {(rows ?? []).map((row) => (
          <li key={row.hash}>
            <Link to="/manifest/$hash" params={{ hash: row.hash }} className="flex flex-col gap-1">
              <span className="flex items-baseline justify-between gap-4">
                <span className="text-base font-medium">{row.strategy}</span>
                <span className="text-sm text-muted-foreground">{row.state}</span>
              </span>
              <span className="text-sm text-muted-foreground">
                {row.mode === null ? row.agent : `${row.agent} · ${MODE[row.mode]}`}
              </span>
              {row.code !== null && (
                <span className="font-mono text-sm text-muted-foreground">{row.code}</span>
              )}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Pending() {
  const { items } = Route.useLoaderData();
  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-4">
        <h1 className="text-lg font-semibold">Approvals</h1>
        <nav className="-mx-3 flex flex-wrap">
          {NAV.map(([to, label]) => (
            <Link key={to} to={to} className={PILL}>
              {label}
            </Link>
          ))}
        </nav>
      </div>
      {items.length === 0 ? (
        <p className="text-muted-foreground">Nothing waiting.</p>
      ) : (
        <ul className="flex flex-col gap-6">
          {items.map((item) => {
            const { text, line } = pendingRow(item);
            return (
              <li key={item.id}>
                <Link to="/approve/$id" params={{ id: item.id }} className="flex flex-col gap-1">
                  <span className="text-base font-medium">{text}</span>
                  {line !== null && (
                    <span className="font-mono text-sm text-muted-foreground">{line}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <EnableRequests />
    </>
  );
}
