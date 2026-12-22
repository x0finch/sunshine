import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@sunshine/kit/select";
import { savedLook } from "@sunshine/kit/look";
import type { KeyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import { useQuery } from "@tanstack/react-query";
import { buttonVariants } from "@sunshine/kit/button";
import { queries, useMe } from "@/api";
import { Meta, Prop } from "@/parts/page";
import { ROLE } from "@/words";

export const accountOf = (k: KeyRecord): string => k.account_name || `账户 ${k.account}`;
export const NO_KEYS: Keys = { trade: null, read: null };

export function AddKey() {
  const me = useMe();
  return (
    <a
      href={`${me?.sign_origin}/?look=${savedLook()}#keys/add`}
      className={buttonVariants({ variant: "ghost", size: "sm" })}
    >
      添加密钥
    </a>
  );
}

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
    <Prop label={`${ROLE[role]}密钥`}>
      {list.length ? (
        <Select
          value={list.some((k) => k.id === p.value[role]) ? p.value[role] : null}
          onValueChange={(v) => v && pick(v)}
          items={list.map((k) => ({ value: k.id, label: `${accountOf(k)}，${k.name}` }))}
        >
          <SelectTrigger aria-label={`${ROLE[role]}密钥`} className="w-full max-w-xs">
            <SelectValue placeholder="选择" />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {list.map((k) => (
                <SelectItem key={k.id} value={k.id}>
                  {accountOf(k)}，{k.name}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : (
        <>
          <Meta>没有可用的</Meta>
          <AddKey />
        </>
      )}
    </Prop>
  );
  return (
    <>
      {trades &&
        field("trade", usable("trade"), (id) => {
          const at = library.keys.find((k) => k.id === id)!.account;
          const read = usable("read", at);
          const kept = read.find((k) => k.id === p.value.read);
          p.set({ trade: id, read: (kept ?? read[0])?.id ?? null });
        })}
      {(!trades || account !== undefined) &&
        field("read", usable("read", account), (id) => p.set({ ...p.value, read: id }))}
    </>
  );
}
