import { keysOf, reads, type StrategyManifest } from "@sunshine/shared/package";
import type { KeyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { buttonVariants } from "@sunshine/kit/button";
import { Skeleton } from "@sunshine/kit/skeleton";
import { queries } from "@/api";
import { Pick } from "@/parts/frame";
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
  const read = useQuery(queries.keys).data;
  // Its rows stand from the start and are filled when the keys come: nothing beneath them moves.
  const library = read ?? { keys: [] };
  const { venue } = p.manifest;
  const roles = keysOf(p.manifest);
  const trades = roles.includes("trade");
  const usable = (role: Role, account?: string) =>
    library.keys.filter(
      (k) =>
        k.state === "usable" &&
        k.role === role &&
        k.venue === venue &&
        (account === undefined || k.account === account),
    );
  const account = trades
    ? library.keys.find((k) => k.id === p.value.trade && k.state === "usable")?.account
    : undefined;
  // Only a key of the trade key's account will do, so what there is of others is not offered.
  const early = trades && account === undefined && usable("read").length > 0;
  const field = (role: Role, list: KeyRecord[], pick: (id: string) => void) => (
    <div className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 text-[0.9375rem]">
      <span className="flex shrink-0 items-baseline gap-2">
        <span>{ROLE[role]}密钥</span>
        {role === "read" && !reads(p.manifest) && (
          <span className="text-[0.8125rem] text-dim">平台用</span>
        )}
      </span>
      {!read ? (
        <Skeleton role="status" aria-label="正在读取" className="h-9 w-32 rounded-full" />
      ) : role === "read" && early ? (
        <span className="text-right text-dim">先选交易密钥</span>
      ) : list.length ? (
        <Pick
          label={`${ROLE[role]}密钥`}
          value={p.value[role]}
          items={list.map((k) => [k.id, `${accountOf(k)}，${k.name}`] as const)}
          set={pick}
        />
      ) : (
        <>
          <span className="flex-1 text-right text-dim">没有可用的</span>
          <Link
            to="/keys"
            search={{ add: role }}
            className={buttonVariants({ variant: "secondary" })}
          >
            添加密钥
          </Link>
        </>
      )}
    </div>
  );
  return (
    <div className="pt-3 pr-4 pl-5 [.sheet_&]:p-0">
      {trades &&
        field("trade", usable("trade"), (id) => {
          const at = library.keys.find((k) => k.id === id)!.account;
          const read = usable("read", at);
          const kept = read.find((k) => k.id === p.value.read);
          p.set({ trade: id, read: (kept ?? read[0])?.id ?? null });
        })}
      {roles.includes("read") &&
        field("read", usable("read", account), (id) => p.set({ ...p.value, read: id }))}
    </div>
  );
}
