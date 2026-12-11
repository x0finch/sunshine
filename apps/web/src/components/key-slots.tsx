import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Badge, type Tone } from "@/components/badge";
import { Dialog, DialogView } from "@/components/dialog";
import { EMPTY, KeyFields, complete } from "@/components/key-fields";
import { MenuItem, RowMenu } from "@/components/row-menu";
import { SignerLine } from "@/components/signer-line";
import { ABOVE, Muted, PHONE, Table, Td, Tr } from "@/components/table";
import { itemHash } from "@/lib/item-hash";
import { buildRequestV2, type ApiKey } from "@/lib/key-intake";
import { ACCESS, readManifest, type Manifest } from "@/lib/manifest";
import { intakeKeys, submitKeys, type Json } from "@/lib/server/console-fns";
import type { AgentStrategy } from "@/lib/server/manifests";
import { shortCode } from "@/lib/short-code";
import { slotStatus, type SlotStatus } from "@/lib/slots";
import { passkeyOver, useAction } from "@/lib/use-action";

/**
 * The strategy's approved manifest, once this browser has hashed it to the hash the engine
 * names: undefined while it hashes, null when it does not match. Only an approved manifest
 * names slots a key can be entered for.
 */
export function useApproved(a: AgentStrategy | null): Manifest | null | undefined {
  const hash = a?.strategy.approvedManifest ?? null;
  const id = a?.strategy.id;
  const body = a?.approved?.body;
  const [checked, setChecked] = useState<{ hash: string; m: Manifest | null } | null>(null);
  useEffect(() => {
    if (hash === null) return;
    const manifest = body === undefined ? null : readManifest(body);
    void (manifest === null ? Promise.resolve(null) : itemHash(manifest)).then((h) =>
      setChecked({
        hash,
        m: manifest !== null && h === hash && manifest.id === id ? manifest : null,
      }),
    );
  }, [hash, body, id]);
  if (hash === null) return null;
  return checked?.hash === hash ? checked.m : undefined;
}

export const slotsOf = (a: AgentStrategy, m: Manifest) =>
  slotStatus(m, a.strategy.readKeys, a.strategy.tradeKeys, a.strategy.readKeyRefusals);

const SLOT_TONE: Record<SlotStatus["state"], Tone> = {
  待录入: "warning",
  已录入: "success",
  已拒绝: "danger",
};

const COLS = "minmax(0,10rem) 4rem 4rem 5rem minmax(0,1fr) 2rem";

/** One row per key slot of an approved manifest: what it holds, and the way to enter its key. */
export function SlotTable(props: {
  strategy: string;
  slots: SlotStatus[];
  onEnter: (slot: string) => void;
}) {
  return (
    <Table label={`${props.strategy} 的密钥槽`} cols={COLS} phoneCols="minmax(0,1fr) auto auto">
      {props.slots.map((s) => (
        <Tr key={s.slot}>
          <Td className={PHONE.title}>
            <span className="truncate font-mono max-lg:text-base">{s.slot}</span>
          </Td>
          <Td className={PHONE.hidden}>
            <Badge tone={s.permission === "trade" ? "warning" : "neutral"}>
              {ACCESS[s.permission]}
            </Badge>
          </Td>
          <Td className={PHONE.hidden}>
            <Muted>{s.holder}</Muted>
          </Td>
          <Td className={PHONE.side}>
            <Badge tone={SLOT_TONE[s.state]}>{s.state}</Badge>
          </Td>
          <Td className={PHONE.meta}>
            {s.refusal !== null ? (
              <span className="truncate text-destructive" title={s.refusal}>
                {s.refusal}
              </span>
            ) : (
              <>
                <Muted className="lg:hidden">{`${ACCESS[s.permission]} · ${s.holder}`}</Muted>
                {s.print !== null && (
                  <Muted mono className="max-lg:hidden">
                    {s.print}
                  </Muted>
                )}
              </>
            )}
          </Td>
          <Td className={`${PHONE.end} ${ABOVE} justify-end`}>
            <RowMenu label={`${s.slot} 的操作`}>
              <MenuItem onSelect={() => props.onEnter(s.slot)}>
                {s.state === "待录入" ? "录入密钥" : "更换密钥"}
              </MenuItem>
            </RowMenu>
          </Td>
        </Tr>
      ))}
    </Table>
  );
}

/**
 * Entering keys for one strategy's slots: one tab per slot, any number of them filled, then
 * one passkey for all. The keys are sealed here, in the browser, before anything is sent.
 */
export function KeyDialog(props: {
  open: { a: AgentStrategy; manifest: Manifest; slot: string } | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const action = useAction();
  const [keys, setKeys] = useState<Record<string, ApiKey>>({});
  const [slot, setSlot] = useState<string | null>(null);
  // The request the signer holds: its code is in the signer's message during the hold.
  const [sent, setSent] = useState<{ code: string; trade: string[] } | null>(null);

  const o = props.open;
  // A new opening starts clean, on the slot it was opened for.
  const [opened, setOpened] = useState(o);
  if (o !== opened) {
    setOpened(o);
    setKeys({});
    setSent(null);
    setSlot(o?.slot ?? null);
  }
  const close = () => {
    setKeys({});
    props.onClose();
  };

  const view = o === null ? null : sent === null ? "enter" : "sent";
  const slots = o === null ? [] : slotsOf(o.a, o.manifest);
  const current = slots.find((s) => s.slot === slot) ?? slots[0];
  const entered = Object.entries(keys).filter(([, k]) => Object.values(k).some(Boolean));
  const ready = entered.length > 0 && entered.every(([, k]) => complete(k));

  const send = () =>
    o !== null &&
    action.run(
      "send",
      async (step) => {
        const approved = o.a.strategy.approvedManifest;
        const recipients = await intakeKeys();
        const request = await buildRequestV2(
          o.manifest,
          approved,
          Object.fromEntries(entered),
          recipients,
        );
        const assertion = await passkeyOver(step, request.id);
        await submitKeys({
          data: { request: request as unknown as { [key: string]: Json }, assertion },
        });
        setKeys({});
        setSent({
          code: shortCode(request.id),
          trade: slots
            .filter((s) => s.permission === "trade" && s.slot in request.envelopes)
            .map((s) => s.slot),
        });
        await router.invalidate();
      },
      "connecting",
    );

  return (
    <Dialog view={view} onClose={close} busy={action.busy}>
      {view === "enter" && o !== null && current !== undefined && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <DialogView
            title={`录入密钥 · ${o.a.strategy.id}`}
            error={action.error}
            actions={
              <>
                <Button type="button" variant="ghost" disabled={action.busy} onClick={close}>
                  取消
                </Button>
                <StatefulButton
                  type="submit"
                  {...action.button("send")}
                  disabled={!ready || action.busy}
                  icon={<Fingerprint />}
                >
                  加密并用通行密钥批准
                </StatefulButton>
              </>
            }
          >
            {slots.length > 1 && (
              <Tabs value={current.slot} onValueChange={setSlot}>
                <TabsList>
                  {slots.map((s) => (
                    <TabsTrigger key={s.slot} value={s.slot}>
                      {`${s.slot} · ${ACCESS[s.permission]}`}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            )}
            <KeyFields
              key={current.slot}
              title={current.slot}
              value={keys[current.slot] ?? EMPTY}
              onChange={(v) => setKeys({ ...keys, [current.slot]: v })}
            />
          </DialogView>
        </form>
      )}
      {view === "sent" && sent !== null && o !== null && (
        <DialogView
          title={`录入密钥 · ${o.a.strategy.id}`}
          actions={<Button onClick={close}>完成</Button>}
        >
          <SignerLine
            line={sent.code}
            state="已发送"
            rows={sent.trade.length === 0 ? undefined : [["密钥槽", sent.trade.join(", ")]]}
          />
        </DialogView>
      )}
    </Dialog>
  );
}
