// A live strategy's limits (#72, #77, the Parameters tab): for each risk-gate limit, the cap the
// release's risk file gives and the value set here, as the supervisor keeps them. Pressing a
// limit opens its change: a value below the one in force is stored at once without a signature;
// any other value is signed with the passkey, and the supervisor holds it, with undo, before it
// applies. The page only stores the change and shows what the supervisor said.
import { StatefulButton, Button } from "@sunshine/ui/components/motion/button";
import { Fingerprint } from "@sunshine/ui/icons";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { Empty, Section } from "@/components/page";
import { Row, Rows } from "@/components/rows";
import { useServerNow } from "@/components/run-controls";
import { RunHead } from "@/components/run-tabs";
import { ABOVE, Muted, PHONE, RowOpen, Table, Td, Tr } from "@/components/table";
import type { Json } from "@/lib/json";
import {
  buildLimitChange,
  LIMIT_WORD,
  lowers,
  shown,
  typedValue,
  type LimitChange,
  type LimitRow,
} from "@/lib/limits";
import { outcomeLine, stage, waitingWord } from "@/lib/requests";
import { stamp } from "@/lib/run-history";
import {
  getTunables,
  listStrategyNames,
  submitLimitChange,
  undoRequest,
} from "@/lib/server/console-fns";
import { soft } from "@/lib/soft";
import { head } from "@/lib/titles";
import { passkeyOver, useAction } from "@/lib/use-action";
import { useRefresh } from "@/lib/use-refresh";

export const Route = createFileRoute("/_authed/run/$id_/limits")({
  loader: async ({ params }) => {
    const [limits, names] = await Promise.all([
      getTunables({ data: params.id }),
      soft(listStrategyNames()),
    ]);
    return { limits, names };
  },
  head,
  component: Limits,
});

/** When a change set the value in force; "—" at the cap. */
const setLine = (r: LimitRow) => (r.setAt === null ? "—" : stamp(r.setAt));

function Limits() {
  const { limits, names } = Route.useLoaderData();
  const { id } = Route.useParams();
  const router = useRouter();
  const action = useAction();
  useRefresh();
  const now = useServerNow(limits.now);
  const [open, setOpen] = useState<LimitRow | null>(null);
  const [text, setText] = useState("");

  // A signed change counts down its hold on its limit's row; an unsigned lowering has no hold.
  const heldOf = (r: LimitRow) => {
    const c = limits.changes.find((x) => x.limit === r.limit);
    if (c === undefined || !c.signed) return null;
    const s = stage(c, limits.holdSecs, now);
    return s.kind === "settled" ? null : { c, s };
  };
  const holding = limits.rows.filter((r) => heldOf(r)?.s.kind === "held").length;
  const waiting =
    limits.rows.some((r) => heldOf(r)?.s.kind === "waiting") ||
    limits.changes.some((c) => !c.signed && stage(c, limits.holdSecs, now).kind !== "settled");
  const was = useRef(holding);
  useEffect(() => {
    if (holding < was.current) void router.invalidate();
    was.current = holding;
  }, [holding, router]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void router.invalidate(), 3000);
    return () => clearInterval(timer);
  }, [waiting, router]);

  const typed = open === null ? null : typedValue(open.limit, text, open.cap);
  const value = typed !== null && "value" in typed ? typed.value : null;
  const lower = open !== null && value !== null && lowers(value, open);
  const same = open !== null && value !== null && value === (open.inForce ?? open.cap);

  const change = () =>
    action.run(
      "change",
      async (step) => {
        if (open === null || value === null || !limits.live) return;
        const r = await buildLimitChange(id, open.limit, value);
        const assertion = lower ? null : await passkeyOver(step, r.id);
        await submitLimitChange({
          data: { request: r as unknown as { [key: string]: Json }, assertion },
        });
        setOpen(null);
        await router.invalidate();
      },
      lower ? "sending" : "connecting",
    );

  const undo = (c: LimitChange) =>
    action.run(
      `undo:${c.id}`,
      async () => {
        await undoRequest({ data: c.id });
        await router.invalidate();
      },
      "sending",
    );

  const latest = limits.changes[0] ?? null;

  return (
    <>
      <RunHead id={id} name={names?.[id]?.name} current="limits" />
      <Section title="限额">
        {limits.rows.length === 0 ? (
          <Empty>没有上线的版本</Empty>
        ) : (
          <Table
            label="限额"
            cols="minmax(10rem,1fr) 8rem 8rem minmax(10rem,1fr) 7rem"
            head={["限额", "生效", "上限", "设置", ""]}
            phoneCols="minmax(0,1fr) auto"
          >
            {limits.rows.map((r) => {
              const h = heldOf(r);
              return (
                <Tr key={r.limit}>
                  <Td className={PHONE.title}>
                    {!limits.live ? (
                      <span className="font-medium">{LIMIT_WORD[r.limit]}</span>
                    ) : (
                      <RowOpen
                        onOpen={() => {
                          setText("");
                          setOpen(r);
                        }}
                      >
                        {LIMIT_WORD[r.limit]}
                      </RowOpen>
                    )}
                  </Td>
                  <Td className={PHONE.side}>
                    <span className="font-mono tabular-nums">
                      {shown(r.limit, r.inForce ?? r.cap)}
                    </span>
                  </Td>
                  <Td className={PHONE.meta}>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      <span className="lg:hidden">上限 </span>
                      {shown(r.limit, r.cap)}
                    </span>
                  </Td>
                  <Td className={PHONE.hidden}>
                    <Muted>{setLine(r)}</Muted>
                  </Td>
                  <Td className={`${PHONE.end} lg:justify-end`}>
                    {h?.s.kind === "held" ? (
                      <StatefulButton
                        variant="secondary"
                        className={ABOVE}
                        {...action.button(`undo:${h.c.id}`)}
                        onClick={() => void undo(h.c)}
                      >
                        撤销
                        <span className="font-mono tabular-nums text-muted-foreground">{`${h.s.left} s`}</span>
                      </StatefulButton>
                    ) : h?.s.kind === "waiting" ? (
                      <Muted>{waitingWord(h.s.on)}</Muted>
                    ) : null}
                  </Td>
                </Tr>
              );
            })}
          </Table>
        )}
        {latest !== null && (
          <p className="text-sm text-muted-foreground" data-testid="limit-outcome">
            {`${LIMIT_WORD[latest.limit]} → ${shown(latest.limit, latest.value)}，${outcomeLine(latest, now)}`}
          </p>
        )}
        {action.error !== null && open === null && (
          <p className="text-sm text-destructive">{action.error}</p>
        )}
      </Section>

      <Dialog view={open?.limit ?? null} onClose={() => setOpen(null)} busy={action.busy}>
        {open !== null && (
          <DialogView
            title={`调整${LIMIT_WORD[open.limit]}？`}
            error={action.errorOf("change")}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={() => setOpen(null)}>
                  取消
                </Button>
                {lower ? (
                  <StatefulButton
                    variant="primary"
                    {...action.button("change")}
                    disabled={action.busy}
                    onClick={() => void change()}
                  >
                    下调
                  </StatefulButton>
                ) : (
                  <StatefulButton
                    variant="primary"
                    {...action.button("change")}
                    disabled={action.busy || value === null || same}
                    icon={<Fingerprint />}
                    onClick={() => void change()}
                  >
                    用通行密钥上调
                  </StatefulButton>
                )}
              </>
            }
          >
            <Rows narrow>
              <Row label="生效" mono>
                {shown(open.limit, open.inForce ?? open.cap)}
              </Row>
              <Row label="上限" mono>
                {shown(open.limit, open.cap)}
              </Row>
            </Rows>
            <Field
              label={
                open.limit === "max_sell_discount_to_mark"
                  ? "新的值（%）"
                  : open.limit === "max_leverage"
                    ? "新的值（倍）"
                    : "新的值"
              }
              inputMode="decimal"
              value={text}
              onChange={setText}
              error={
                text.trim() === "" || typed === null || "value" in typed
                  ? same
                    ? "与生效值相同"
                    : undefined
                  : typed.problem
              }
              reserveErrorLine
            />
            {value !== null && !same && (
              <p className="text-sm">
                {lower ? "立即生效，不需要签名" : `等待 ${limits.holdSecs} 秒后生效，期间可以撤销`}
              </p>
            )}
          </DialogView>
        )}
      </Dialog>
    </>
  );
}
