// A live strategy's operator actions (#72): pause or resume new positions, resume trading, and
// close now. Each is signed with the passkey once, stored for the signer and the supervisor,
// and held by them for the hold period; during the hold its pill counts down and undoes it, with
// no signature. The page never writes the engine's rows: it only stores the request.
import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Instrument } from "@/components/instrument";
import { Row, Rows } from "@/components/rows";
import type { Json } from "@/lib/json";
import {
  buildCloseRequest,
  buildPauseRequest,
  closePositions,
  holdLeft,
  type HeldRequest,
} from "@/lib/requests";
import { buildEngineResume } from "@/lib/resume";
import type { Trading } from "@/lib/run-board";
import {
  submitCloseRequest,
  submitPauseRequest,
  submitResume,
  undoRequest,
} from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";

export interface Controls {
  paused: boolean;
  holdSecs: number;
  requests: HeldRequest[];
  /** The server's clock at the read. */
  now: string;
}

type Ask = "pause" | "resume" | "trade" | "close";

const TITLE: Record<Ask, string> = {
  pause: "暂停开仓？",
  resume: "恢复开仓？",
  trade: "恢复交易？",
  close: "立刻平仓并暂停开仓？",
};
const PILL: Record<Ask, string> = {
  pause: "暂停开仓",
  resume: "恢复开仓",
  trade: "恢复交易",
  close: "立刻平仓",
};
/** Which pill a held request counts down on. */
const SLOT: Record<HeldRequest["kind"], "left" | "close"> = {
  pause: "left",
  resume: "left",
  engine_resume: "left",
  close: "close",
};

/**
 * The server's clock now, ticking each second, from its offset to this browser's at the last
 * read. The first render uses the read's own time, so the server's markup and the browser's agree.
 */
function useServerNow(read: string): number {
  const [clock, setClock] = useState<{ read: string; now: number } | null>(null);
  useEffect(() => {
    const offset = Date.parse(read) - Date.now();
    const tick = () => setClock({ read, now: Date.now() + offset });
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [read]);
  return clock?.read === read ? clock.now : Date.parse(read);
}

export function RunControls(props: {
  strategy: string;
  trading: Trading;
  reason: string | null;
  /** What a resume of trading names: the strategy, or `*` when the global state tightened it. */
  resumeOf: string;
  positions: { instrument: string; contracts: string }[];
  controls: Controls;
}) {
  const { strategy, trading, controls } = props;
  const router = useRouter();
  const action = useAction();
  const [ask, setAsk] = useState<Ask | null>(null);
  const now = useServerNow(controls.now);

  const inHold = controls.requests.filter(
    (r) => !r.undone && holdLeft(r.at, controls.holdSecs, now) > 0,
  );
  const held = (slot: "left" | "close") => inHold.find((r) => SLOT[r.kind] === slot) ?? null;
  const left: Ask = trading !== "ACTIVE" ? "trade" : controls.paused ? "resume" : "pause";
  const positions = closePositions(props.positions);

  // When a hold ends, read again: the pill returns to its state, the history shows the change.
  const holding = inHold.length;
  const was = useRef(holding);
  useEffect(() => {
    if (holding < was.current) void router.invalidate();
    was.current = holding;
  }, [holding, router]);

  const sign = (which: Ask) =>
    action.run(
      which,
      async (step) => {
        if (which === "close") {
          const r = await buildCloseRequest(strategy, props.positions);
          const assertion = await passkeyOver(step, r.id);
          await submitCloseRequest({
            data: { request: r as unknown as { [key: string]: Json }, assertion },
          });
        } else if (which === "trade") {
          if (trading === "ACTIVE") throw new Error("交易状态已变化，请刷新");
          const r = await buildEngineResume(props.resumeOf, trading, props.reason ?? "");
          const assertion = await passkeyOver(step, r.id);
          await submitResume({
            data: { resume: r as unknown as { [key: string]: Json }, assertion },
          });
        } else {
          const r = await buildPauseRequest(strategy, which);
          const assertion = await passkeyOver(step, r.id);
          await submitPauseRequest({
            data: { request: r as unknown as { [key: string]: Json }, assertion },
          });
        }
        setAsk(null);
        await router.invalidate();
      },
      "connecting",
    );

  const undo = (r: HeldRequest) =>
    action.run(
      `undo:${r.id}`,
      async () => {
        await undoRequest({ data: r.id });
        await router.invalidate();
      },
      "sending",
    );

  const pill = (slot: "left" | "close", which: Ask, disabled = false) => {
    const h = held(slot);
    if (h !== null)
      return (
        <StatefulButton
          variant="secondary"
          {...action.button(`undo:${h.id}`)}
          onClick={() => void undo(h)}
        >
          <span className="font-mono tabular-nums text-muted-foreground">
            {`${holdLeft(h.at, controls.holdSecs, now)} s`}
          </span>
          撤销
        </StatefulButton>
      );
    return (
      <Button
        variant="secondary"
        disabled={disabled || action.busy}
        onClick={() => setAsk(which)}
        className={cn(which === "close" && !disabled && "text-destructive")}
      >
        {PILL[which]}
      </Button>
    );
  };

  const pills = (
    <>
      {pill("left", left)}
      {pill("close", "close", positions.length === 0)}
    </>
  );

  return (
    <>
      {/* Wide: in the header, on the right. Phone: two pills fixed above the navigation. */}
      <div className="hidden items-center gap-3 md:flex">{pills}</div>
      <div className="fixed inset-x-0 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+5rem)] z-20 flex justify-center gap-3 md:hidden">
        {pills}
      </div>
      {action.error !== null && ask === null && (
        <p className="text-sm text-destructive">{action.error}</p>
      )}

      <Dialog view={ask} onClose={() => setAsk(null)} busy={action.busy}>
        {ask !== null && (
          <DialogView
            title={TITLE[ask]}
            error={action.errorOf(ask)}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={() => setAsk(null)}>
                  取消
                </Button>
                <StatefulButton
                  variant={ask === "close" ? "destructive" : "primary"}
                  {...action.button(ask)}
                  icon={<Fingerprint />}
                  onClick={() => void sign(ask)}
                >
                  {`用通行密钥${PILL[ask]}`}
                </StatefulButton>
              </>
            }
          >
            {ask === "close" ? (
              <>
                <p className="text-sm">{`等待 ${controls.holdSecs} 秒后平掉下列全部仓位，并暂停开仓`}</p>
                <Rows narrow>
                  {positions.map((p) => (
                    <Row key={p.instrument} label={<Instrument name={p.instrument} />} mono>
                      {`${p.side === "short" ? "-" : ""}${p.contracts}`}
                    </Row>
                  ))}
                </Rows>
              </>
            ) : (
              <Rows narrow>
                <Row label="策略" mono>
                  {ask === "trade" && props.resumeOf === "*" ? "全部策略" : strategy}
                </Row>
                {ask === "trade" && props.reason !== null && <Row label="原因">{props.reason}</Row>}
              </Rows>
            )}
          </DialogView>
        )}
      </Dialog>
    </>
  );
}
