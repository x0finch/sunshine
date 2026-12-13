import { subaccountTitle } from "@/lib/library";

/** A sub-account as the key library page names it: its name with the uid beside it, or the uid. */
export function Subaccount(props: { uid: string; names: Record<string, string> | null }) {
  const title = subaccountTitle(props.uid, props.names ?? {});
  if (title === props.uid) return <span className="font-mono">{props.uid}</span>;
  return (
    <span className="inline-flex min-w-0 items-baseline gap-2">
      <span className="truncate">{title}</span>
      <span className="font-mono text-muted-foreground">{props.uid}</span>
    </span>
  );
}
