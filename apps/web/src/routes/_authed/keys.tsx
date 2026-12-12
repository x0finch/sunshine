import { Button } from "@sunshine/ui/components/motion/button";
import { Plus } from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AddKeyDialog } from "@/components/add-key";
import { Badge, EnvBadge } from "@/components/badge";
import { Empty, PageHead } from "@/components/page";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { ENV_LABEL } from "@/lib/env";
import { keyName, libraryGroups, ROLE_OF, STATE_WORD, type KeyGroup } from "@/lib/library";
import { ACCESS } from "@/lib/manifest";
import { getLibrary } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";

export const Route = createFileRoute("/_authed/keys")({
  loader: () => getLibrary(),
  head,
  component: Keys,
});

const REFUSED = new Set(["refused", "venue_refused"]);

/** One OKX sub-account's keys: its name, its uid beside it, then a row per key. */
function Group(props: { group: KeyGroup }) {
  const g = props.group;
  const title = g.uid === null ? "待核验" : (g.account ?? g.uid);
  return (
    <section aria-label={title} className="flex flex-col gap-4">
      <div className="flex min-w-0 items-baseline gap-4">
        <h2 className="truncate text-base font-semibold">{title}</h2>
        {g.uid !== null && g.account !== null && (
          <span className="truncate font-mono text-sm text-muted-foreground">{g.uid}</span>
        )}
      </div>
      <Table
        label={`${title} 的密钥`}
        cols="minmax(0,1.4fr) 4rem 4.5rem minmax(0,1fr) minmax(0,1.2fr)"
        phoneCols="minmax(0,1fr) auto"
      >
        {g.keys.map((k) => (
          <Tr key={`${k.holder} ${k.keyId}`}>
            <Td className={PHONE.title}>
              <span className="truncate font-medium max-lg:text-base" title={k.keyId}>
                {keyName(k)}
              </span>
            </Td>
            <Td className={PHONE.hidden}>
              <Badge>{ACCESS[ROLE_OF[k.holder]]}</Badge>
            </Td>
            <Td className={PHONE.hidden}>
              {k.env === null ? <Muted>—</Muted> : <EnvBadge env={k.env} />}
            </Td>
            <Td className={PHONE.side}>
              <span
                className={cn(
                  "truncate",
                  REFUSED.has(k.state) && "text-neg",
                  (k.state === "pending" || k.state === "removed") && "text-muted-foreground",
                )}
                title={k.reason ?? undefined}
              >
                {STATE_WORD[k.state]}
                {k.holder === "signer" && k.ipBound === false && " · 未绑 IP"}
              </span>
            </Td>
            <Td className={cn(PHONE.meta, "lg:justify-end")}>
              <Muted className="lg:hidden">
                {[
                  ACCESS[ROLE_OF[k.holder]],
                  k.env === null ? null : ENV_LABEL[k.env],
                  k.bound?.strategy,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Muted>
              <Muted className="max-lg:hidden">{k.bound?.strategy ?? "—"}</Muted>
            </Td>
          </Tr>
        ))}
      </Table>
    </section>
  );
}

/** The key library, by the OKX sub-account each key's holder reported. */
function Keys() {
  const { keys, accounts } = Route.useLoaderData();
  const [adding, setAdding] = useState(false);
  const groups = libraryGroups(keys, accounts);
  return (
    <>
      <PageHead
        title="密钥"
        action={
          <Button size="md" onClick={() => setAdding(true)}>
            <Plus />
            添加密钥
          </Button>
        }
      />
      {groups.length === 0 ? (
        <Empty>密钥库为空</Empty>
      ) : (
        <div className="flex flex-col gap-12">
          {groups.map((g) => (
            <Group key={g.uid ?? ""} group={g} />
          ))}
        </div>
      )}
      <AddKeyDialog open={adding} onClose={() => setAdding(false)} />
    </>
  );
}
