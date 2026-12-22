import type { KeyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { buttonVariants } from "@sunshine/kit/button";
import { queries } from "@/api";
import { Pick } from "@/parts/frame";
import { ROLE } from "@/words";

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

/** A picker for each key a strategy needs: the read-only one follows the trade key's account. */
export function KeyPicker(p: {
  venue: string;
  trades: boolean;
  value: Keys;
  set: (k: Keys) => void;
}) {
  const library = useQuery(queries.keys).data;
  if (!library) return null;
  const { trades } = p;
  const usable = (role: "trade" | "read", account?: string) =>
    library.keys.filter(
      (k) =>
        k.state === "usable" &&
        k.role === role &&
        k.venue === p.venue &&
        (account === undefined || k.account === account),
    );
  const account = trades
    ? library.keys.find((k) => k.id === p.value.trade && k.state === "usable")?.account
    : undefined;
  const field = (role: "trade" | "read", list: KeyRecord[], pick: (id: string) => void) => (
    <div className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 text-[0.9375rem]">
      <span className="shrink-0">{ROLE[role]}密钥</span>
      {list.length ? (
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
            search={{ add: true }}
            className={buttonVariants({ variant: "secondary", size: "sm" })}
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
      {(!trades || account !== undefined) &&
        field("read", usable("read", account), (id) => p.set({ ...p.value, read: id }))}
    </div>
  );
}
