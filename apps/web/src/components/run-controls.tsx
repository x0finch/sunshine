// A live strategy's operator actions (#72): pause or resume new positions, resume trading, and
// close now. Each is signed with the passkey once, stored for the signer and the supervisor,
// and held by them for the hold period; during the hold its pill counts down and undoes it, with
// no signature. Once this console's estimate of the hold has run out, the pill says whom it waits
// for until the signer and the supervisor say what became of it (request_outcomes), and a line
// under the pills shows what each said about the latest request. The page never writes the
// engine's rows: it only stores the request.
import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { cn } from "@sunshine/ui/lib/utils";
import { Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Instrument } from "@/components/instrument";
import { Row, Rows } from "@/components/rows";
import type { Json } from "@/lib/json";
import {
  buildCloseRequest,
  buildPauseRequest,
  closePositions,
  closing,
  type HeldRequest,
  outcomeLine,
  REQUEST_WORD,
  stage,
  type Stage,
  waitingWord,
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
/** Which pill a held request counts down on; a limit change has none (the parameters tab). */
const SLOT: Partial<Record<HeldRequest["kind"], "left" | "close">> = {
  pause: "left",
  resume: "left",
  engine_resume: "left",
  close: "close",
};

/**
 * The server's clock now, ticking each second, from its offset to this browser's at the last
 * read. The first render uses the read's own time, so the server's markup and the browser's agree.
 */
export function useServerNow(read: string): number {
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
  /** When the host last reported the positions shown, as an ISO time; null if never. */
  reportedAt: string | null;
  controls: Controls;
  /** The strategy's own pills (bind keys, take off), after these on a wide screen. */
  more?: ReactNode;
}) {
  const { strategy, trading, controls } = props;
  const router = useRouter();
  const action = useAction();
  const [ask, setAsk] = useState<Ask | null>(null);
  const now = useServerNow(controls.now);

  // Requests come newest first: each pill follows the newest request of its own kind.
  const latest = (slot: "left" | "close") =>
    controls.requests.find((r) => SLOT[r.kind] === slot) ?? null;
  const at = (slot: "left" | "close"): { r: HeldRequest; s: Stage } | null => {
    const r = latest(slot);
    return r === null ? null : { r, s: stage(r, controls.holdSecs, now) };
  };
  const slots = { left: at("left"), close: at("close") };
  const left: Ask = trading !== "ACTIVE" ? "trade" : controls.paused ? "resume" : "pause";
  const positions = closePositions(props.positions);
  const last = controls.requests[0] ?? null;
  const reportedAt = props.reportedAt === null ? null : Date.parse(props.reportedAt);
  const closeUnderWay = closing(slots.close?.r ?? null, reportedAt, now);

  // On a phone the strip is fixed above the navigation: the page pads its bottom by the strip's
  // height (--phone-strip, read in _authed.tsx), so its last row scrolls clear of it.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = strip.current;
    if (el === null) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty("--phone-strip", `${el.offsetHeight}px`);
    set();
    const seen = new ResizeObserver(set);
    seen.observe(el);
    return () => {
      seen.disconnect();
      root.style.removeProperty("--phone-strip");
    };
  }, []);

  // When a hold ends, read again; while a request waits for its outcome, read again every few
  // seconds, until the signer and the supervisor have said what became of it.
  const holding = [slots.left, slots.close].filter((x) => x?.s.kind === "held").length;
  const waiting = [slots.left, slots.close].some((x) => x?.s.kind === "waiting");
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
    const h = slots[slot];
    if (h?.s.kind === "held")
      return (
        <StatefulButton
          variant="secondary"
          {...action.button(`undo:${h.r.id}`)}
          onClick={() => void undo(h.r)}
        >
          撤销
          <span className="font-mono tabular-nums text-muted-foreground">{`· ${h.s.left} s`}</span>
        </StatefulButton>
      );
    if (h?.s.kind === "waiting")
      return (
        <Button variant="secondary" disabled>
          {waitingWord(h.s.on)}
        </Button>
      );
    if (slot === "close" && closeUnderWay)
      return (
        <Button variant="secondary" disabled>
          平仓中
        </Button>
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
  // What the signer and the supervisor said became of the latest request; display only.
  const outcome = last !== null && (
    <p className="text-sm text-muted-foreground" data-testid="request-outcome">
      {`${REQUEST_WORD[last.kind]} · ${outcomeLine(last, now)}`}
    </p>
  );

  return (
    <>
      {/* Wide: in the header, on the right. Phone: two pills fixed above the navigation. */}
      <div className="hidden flex-col items-end gap-2 md:flex">
        <div className="flex items-center gap-3">
          {pills}
          {props.more}
        </div>
        {outcome}
      </div>
      <div
        ref={strip}
        className="fixed inset-x-0 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4.5rem)] z-20 flex flex-col items-center gap-2 border-t border-border bg-background px-4 py-3 text-center md:hidden"
      >
        <div className="flex justify-center gap-3">{pills}</div>
        {outcome}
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
                  variant="primary"
                  {...action.button(ask)}
                  icon={<Fingerprint />}
                  onClick={() => void sign(ask)}
                >
                  {ask === "close" ? "用通行密钥确认" : `用通行密钥${PILL[ask]}`}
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
