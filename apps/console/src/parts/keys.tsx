import { keysOf, reads, type StrategyManifest } from "@sunshine/shared/package";
import type { KeyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@sunshine/kit/button";
import { useState } from "react";
import { queries } from "@/api";
import { Pick } from "@/parts/frame";
import { Sheets } from "@/parts/sheet";
import { AddKey } from "@/sign/add-key";
import { ROLE, type Role } from "@/words";

export const accountOf = (k: KeyRecord): string => k.account_name || `账户 ${k.account}`;
export const NO_KEYS: Keys = { trade: null, read: null };

/** The keys chosen, without those that can be used no more. */
export function useUsable(keys: Keys, owner: boolean): Keys {
  const library = useQuery({ ...queries.keys, enabled: owner }).data;
  if (!library) return keys;
  const kept = (id: string | null) =>
    library.keys.some((k) => k.id === id && k.state === "usable") ? id : null;
  return { trade: kept(keys.trade), read: kept(keys.read) };
}

/** The keys chosen that this version needs, and in a word which one is still missing. */
export function needed(manifest: StrategyManifest, chosen: Keys): { keys: Keys; missing: string } {
  const roles = keysOf(manifest);
  const keep = (role: Role) => (roles.includes(role) ? chosen[role] : null);
  const keys = { trade: keep("trade"), read: keep("read") };
  const first = roles.find((role) => !keys[role]);
  return { keys, missing: first ? `还缺${ROLE[first]}密钥` : "" };
}

/** A row for each key a strategy needs, from the start: the read-only one follows the trade key's
 * account. */
export function KeyPicker(p: { manifest: StrategyManifest; value: Keys; set: (k: Keys) => void }) {
  const library = useQuery(queries.keys).data;
  const client = useQueryClient();
  const [adding, setAdding] = useState<Role | null>(null);
  if (!library) return null;
  const { venue } = p.manifest;
  const roles = keysOf(p.manifest);
  const trades = roles.includes("trade");
  const usable = (role: Role, account?: string, keys = library.keys) =>
    keys.filter(
      (k) =>
        k.state === "usable" &&
        k.role === role &&
        k.venue === venue &&
        (account === undefined || k.account === account),
    );
  const account = trades
    ? library.keys.find((k) => k.id === p.value.trade && k.state === "usable")?.account
    : undefined;
  const pick = (role: Role, id: string, keys = library.keys) => {
    if (role === "read") return p.set({ ...p.value, read: id });
    const at = keys.find((k) => k.id === id)!.account;
    const read = usable("read", at, keys);
    const kept = read.find((k) => k.id === p.value.read);
    p.set({ trade: id, read: (kept ?? read[0])?.id ?? null });
  };
  /** One just added is chosen, where it could be chosen by hand. */
  const added = (id: string) => {
    const { keys } = client.getQueryData(queries.keys.queryKey)!;
    const role = roles.find((r) => usable(r, undefined, keys).some((k) => k.id === id));
    if (role === "trade" || !trades) return role && pick(role, id, keys);
    if (role && account && usable(role, account, keys).some((k) => k.id === id)) pick(role, id);
  };
  // Only a key of the trade key's account will do, so what there is of others is not offered.
  const early = trades && account === undefined && usable("read").length > 0;
  const field = (role: Role, list: KeyRecord[]) => (
    <div className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 text-[0.9375rem]">
      <span className="flex shrink-0 items-baseline gap-2">
        <span>{ROLE[role]}密钥</span>
        {role === "read" && !reads(p.manifest) && (
          <span className="text-[0.8125rem] text-dim">平台用</span>
        )}
      </span>
      {role === "read" && early ? (
        <span className="text-right text-dim">先选交易密钥</span>
      ) : list.length ? (
        <Pick
          label={`${ROLE[role]}密钥`}
          value={p.value[role]}
          items={list.map((k) => [k.id, `${accountOf(k)}，${k.name}`] as const)}
          set={(id) => pick(role, id)}
        />
      ) : (
        <>
          <span className="flex-1 text-right text-dim">没有可用的</span>
          <Button variant="secondary" size="sm" onClick={() => setAdding(role)}>
            添加密钥
          </Button>
        </>
      )}
    </div>
  );
  return (
    <div className="pt-3 pr-4 pl-5 [.sheet_&]:p-0">
      {trades && field("trade", usable("trade"))}
      {roles.includes("read") && field("read", usable("read", account))}
      <Sheets>
        {adding && (
          <AddKey library={library} role={adding} onClose={() => setAdding(null)} onAdded={added} />
        )}
      </Sheets>
    </div>
  );
}
