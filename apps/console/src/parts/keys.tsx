import { exchangeName, secretOf, secretWord } from "@sunshine/capabilities/sign";
import { keysOf, reads, keyedBy, type Manifest } from "@sunshine/strategy/package";
import type { KeyRecord } from "@sunshine/shared/records";
import type { Keys } from "@sunshine/shared/requests";
import { Skeleton } from "@sunshine/kit/skeleton";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Pick } from "@/parts/controls";
import { useState } from "react";
import { queries } from "@/api";
import { Sheets } from "@/parts/sheet";
import { AddKey } from "@/sign/add-key";

export const accountOf = (k: KeyRecord): string => k.accountName || `账户@${k.account.slice(-4)}`;
export const NO_KEYS: Keys = {};

/** The keys chosen, without those that can be used no more. */
export function useUsable(keys: Keys, owner: boolean): Keys {
  const library = useQuery({ ...queries.keys, enabled: owner }).data;
  if (!library) return keys;
  const usable = new Set(library.keys.filter((k) => k.state === "usable").map((k) => k.id));
  return Object.fromEntries(Object.entries(keys).filter(([, id]) => usable.has(id)));
}

/** The keys chosen that this version needs, and in a word which one is still missing. */
export function needed(manifest: Manifest, chosen: Keys): { keys: Keys; missing: string } {
  const secrets = keysOf(manifest);
  const keys = Object.fromEntries(
    Object.entries(chosen).filter(([secret]) => secrets.includes(secret)),
  );
  const first = secrets.find((secret) => !keys[secret]);
  const word = first && secretWord(keyedBy(manifest) ?? "", first);
  return { keys, missing: word ? `还缺${word}密钥` : "" };
}

/** A row for each key a strategy needs, from the start: the others follow the first one's account. */
export function KeyPicker(p: { manifest: Manifest; value: Keys; set: (k: Keys) => void }) {
  const read = useQuery(queries.keys).data;
  // Its rows stand from the start and are filled when the keys come: nothing beneath them moves.
  const library = read ?? { keys: [] };
  const client = useQueryClient();
  const [adding, setAdding] = useState<string | null>(null);
  const capability = keyedBy(p.manifest) ?? "";
  const secrets = keysOf(p.manifest);
  const [first, ...others] = secrets;
  const usable = (secret: string, account?: string, keys = library.keys) =>
    keys.filter(
      (k) =>
        k.state === "usable" &&
        k.secret === secret &&
        k.capability === capability &&
        (account === undefined || k.account === account),
    );
  const picked = secrets.map((secret) => p.value[secret]).find((id) => id !== undefined);
  const chosen = library.keys.find((k) => k.id === picked && k.state === "usable");
  const account = first && p.value[first] ? chosen?.account : undefined;
  const several = new Set(library.keys.filter((k) => k.state === "usable").map((k) => k.account));
  const pick = (secret: string, id: string, keys = library.keys) => {
    if (secret !== first) return p.set({ ...p.value, [secret]: id });
    const at = keys.find((k) => k.id === id)!.account;
    const followed = others.flatMap((other) => {
      const there = usable(other, at, keys);
      const kept = there.find((k) => k.id === p.value[other]) ?? there[0];
      return kept ? [[other, kept.id] as const] : [];
    });
    p.set({ [secret]: id, ...Object.fromEntries(followed) });
  };
  /** One just added is chosen, where it could be chosen by hand. */
  const added = (id: string) => {
    const { keys } = client.getQueryData(queries.keys.queryKey)!;
    const within = (secret: string) => (secret === first ? undefined : account);
    const secret = secrets.find((s) => usable(s, within(s), keys).some((k) => k.id === id));
    if (secret) pick(secret, id, keys);
  };
  const field = (secret: string) => {
    const word = `${secretWord(capability, secret)}密钥`;
    const list = usable(secret, secret === first ? undefined : account);
    return (
      <div
        key={secret}
        className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 text-[0.9375rem]"
      >
        <span className="flex shrink-0 items-baseline gap-2">
          <span>{word}</span>
          {secretOf(capability, secret)?.signing === "auto" && !reads(p.manifest) && (
            <span className="text-[0.8125rem] text-dim">引擎查询用</span>
          )}
        </span>
        {!read ? (
          <Skeleton role="status" aria-label="正在读取" className="h-9 w-32 rounded-full" />
        ) : list.length ? (
          <Pick
            label={word}
            value={p.value[secret] ?? null}
            items={list.map(
              (k) => [k.id, several.size > 1 ? `${k.name}，${accountOf(k)}` : k.name] as const,
            )}
            set={(id) => pick(secret, id)}
          />
        ) : (
          <>
            <span className="flex-1 text-right text-dim">还没有</span>
            <Button variant="secondary" onClick={() => setAdding(secret)}>
              添加密钥
            </Button>
          </>
        )}
      </div>
    );
  };
  return (
    <div className="pt-3 pr-4 pl-5 [.sheet_&]:p-0">
      {(chosen || (!read && picked)) && (
        <p className="pt-1 text-[0.8125rem] text-dim">
          {exchangeName(capability)} {chosen && accountOf(chosen)}
        </p>
      )}
      {secrets.map(field)}
      <Sheets>
        {read && adding && (
          <AddKey
            library={read}
            wanted={{ capability, secret: adding }}
            onClose={() => setAdding(null)}
            onAdded={added}
          />
        )}
      </Sheets>
    </div>
  );
}
