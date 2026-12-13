import { Button } from "@sunshine/ui/components/motion/button";
import { Plus } from "@sunshine/ui/icons";
import { cn } from "@sunshine/ui/lib/utils";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { AddKeyDialog } from "@/components/add-key";
import { Badge, EnvBadge } from "@/components/badge";
import { Parts } from "@/components/parts";
import { Empty, PageHead } from "@/components/page";
import { RenameDialog } from "@/components/rename-dialog";
import { MenuItem, RowMenu } from "@/components/row-menu";
import { Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { ENV_LABEL } from "@/lib/env";
import {
  keyName,
  libraryGroups,
  pendingKeys,
  ROLE_OF,
  STATE_WORD,
  type KeyGroup,
  type LibraryKey,
} from "@/lib/library";
import { ACCESS } from "@/lib/manifest";
import { getLibrary, nameSubaccount, renameLibraryKey } from "@/lib/server/console-fns";
import { head } from "@/lib/titles";
import { useRefreshWhile } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/keys")({
  loader: () => getLibrary(),
  head,
  component: Keys,
});

const REFUSED = new Set(["refused", "venue_refused"]);

/** What a rename dialog renames: a key, or a sub-account by its uid. */
type Renaming =
  | { kind: "key"; key: LibraryKey }
  | { kind: "subaccount"; uid: string; name: string | null };

/** One OKX sub-account's keys: its name, its uid beside it, then a row per key. */
function Group(props: { group: KeyGroup; onRename: (r: Renaming) => void }) {
  const g = props.group;
  const uid = g.uid;
  const title = uid === null ? "待核验" : (g.name ?? uid);
  return (
    <section aria-label={title} className="flex flex-col gap-4">
      <div className="group/head flex min-w-0 items-center gap-4">
        <h2 className="truncate text-base font-semibold">{title}</h2>
        {uid !== null && g.name !== null && (
          <span className="truncate font-mono text-sm text-muted-foreground">{uid}</span>
        )}
        {uid !== null && (
          <div className="ml-auto lg:opacity-0 lg:group-hover/head:opacity-100 lg:group-focus-within/head:opacity-100">
            <RowMenu label={`${title} 的操作`}>
              <MenuItem onSelect={() => props.onRename({ kind: "subaccount", uid, name: g.name })}>
                重命名
              </MenuItem>
            </RowMenu>
          </div>
        )}
      </div>
      <Table
        label={`${title} 的密钥`}
        cols="minmax(0,1.4fr) 4rem 4.5rem minmax(0,1fr) minmax(0,1.2fr) 2.5rem"
        phoneCols="minmax(0,1fr) auto auto"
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
                {k.holder === "signer" && k.ipBound === false && (
                  <span className="ml-3">未绑 IP</span>
                )}
              </span>
            </Td>
            <Td className={cn(PHONE.meta, "lg:justify-end")}>
              <Muted className="lg:hidden">
                <Parts>
                  {[
                    ACCESS[ROLE_OF[k.holder]],
                    k.env === null ? null : ENV_LABEL[k.env],
                    k.bound?.strategy,
                  ]}
                </Parts>
              </Muted>
              <Muted className="max-lg:hidden">{k.bound?.strategy ?? "—"}</Muted>
            </Td>
            <Td className={`${PHONE.end} justify-end`}>
              <RowMenu label={`${keyName(k)} 的操作`}>
                <MenuItem onSelect={() => props.onRename({ kind: "key", key: k })}>重命名</MenuItem>
              </RowMenu>
            </Td>
          </Tr>
        ))}
      </Table>
    </section>
  );
}

/** The key library, by the OKX sub-account each key's holder reported. */
function Keys() {
  const { keys, subaccounts } = Route.useLoaderData();
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const groups = libraryGroups(keys, subaccounts);
  useRefreshWhile(pendingKeys(keys));
  const save = async (name: string) => {
    if (renaming === null) return;
    if (renaming.kind === "key") {
      const k = renaming.key;
      await renameLibraryKey({ data: { keyId: k.keyId, holder: k.holder, name } });
    } else {
      await nameSubaccount({ data: { uid: renaming.uid, name } });
    }
  };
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
            <Group key={g.uid ?? ""} group={g} onRename={setRenaming} />
          ))}
        </div>
      )}
      <AddKeyDialog open={adding} onClose={() => setAdding(false)} />
      <RenameDialog
        title={
          renaming === null
            ? null
            : renaming.kind === "key"
              ? `重命名密钥 ${keyName(renaming.key)}`
              : `重命名子账户 ${renaming.uid}`
        }
        initial={
          renaming === null
            ? ""
            : renaming.kind === "key"
              ? (renaming.key.name ?? "")
              : (renaming.name ?? "")
        }
        onClose={() => setRenaming(null)}
        onSave={save}
      />
    </>
  );
}
