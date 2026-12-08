import { Link, createFileRoute } from "@tanstack/react-router";
import { describe } from "@/lib/describe";
import { shortCode, signerLine } from "@/lib/short-code";
import { listPending } from "@/lib/server/engine";

export const Route = createFileRoute("/_authed/")({
  loader: () => listPending(),
  component: Pending,
});

function Pending() {
  const items = Route.useLoaderData();
  return (
    <>
      <div className="flex items-baseline justify-between">
        <h1 className="text-[18px] font-semibold">Approvals</h1>
        <nav className="flex gap-6 text-sm text-muted-foreground">
          <Link to="/strategies">Strategies</Link>
          <Link to="/keys">Keys</Link>
          <Link to="/passkey">Passkey</Link>
        </nav>
      </div>
      {items.length === 0 ? (
        <p className="text-muted-foreground">Nothing waiting.</p>
      ) : (
        <ul className="flex flex-col gap-6">
          {items.map((item) => (
            <li key={item.id}>
              <Link to="/approve/$id" params={{ id: item.id }} className="flex flex-col gap-1">
                <span className="text-base font-medium">{describe(item.body)}</span>
                <span className="font-mono text-sm text-muted-foreground">
                  {signerLine(Number(item.body.nonce), shortCode(item.id))}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
