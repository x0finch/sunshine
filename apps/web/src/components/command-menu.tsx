// A live strategy's 操作 menu: the platform's default commands (pause or resume opens, close
// now), then the strategy's own, each a submenu of its buttons with the one in force marked.
// Every press is signed with the passkey once and stored for the supervisor, which holds it; in
// the hold a pill beside the menu counts down and undoes it, with no signature. Once this
// console's estimate of the hold has run out, the pill says whom it waits for until the supervisor
// says what became of it, and a line under the menu shows that and the strategy's answer. A new
// set of buttons in the answer is offered under it, each a press like any other. The page never
// writes the engine's rows and never judges a command: it only stores the press.
import { useRefreshWhile } from "@/lib/use-refresh";
import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@sunshine/ui/components/motion/dropdown-menu";
import { ChevronDown, Fingerprint } from "@sunshine/ui/icons";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogView } from "@/components/dialog";
import { Row, Rows } from "@/components/rows";
import { menuOf, pressOf, type MenuEntry, type Panel, type Press } from "@/lib/commands";
import type { Json } from "@/lib/json";
import { KIND } from "@/lib/manifest";
import {
  buildCommandRequest,
  type HeldRequest,
  outcomeLine,
  stage,
  waitingWord,
} from "@/lib/requests";
import { submitCommandRequest, undoRequest } from "@/lib/server/console-fns";
import { passkeyOver, useAction } from "@/lib/use-action";

export interface Commands {
  /** What the strategy last declared; null before it declared anything. */
  panel: Panel | null;
  holdSecs: number;
  requests: HeldRequest[];
  /** The server's clock at the read. */
  now: string;
  /** A data source: it has no pause, resume or close, only the commands it declared. */
  source?: boolean;
}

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

function Entry(props: { e: MenuEntry; onPress: (p: Press) => void; disabled: boolean }) {
  const { e } = props;
  if (e.kind === "item")
    return (
      <DropdownMenuItem
        tone={e.destructive ? "destructive" : "default"}
        disabled={props.disabled}
        onSelect={() => props.onPress(e.press)}
      >
        {e.label}
      </DropdownMenuItem>
    );
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={props.disabled} textValue={e.label}>
        {e.label}
        {e.current !== null && <span className="ml-auto text-muted-foreground">{e.current}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-40">
        <DropdownMenuRadioGroup
          value={e.currentData ?? ""}
          onValueChange={(data) => {
            const c = e.choices.find((x) => x.data === data);
            if (c !== undefined) props.onPress(c.press);
          }}
        >
          {e.choices.map((c) => (
            <DropdownMenuRadioItem key={c.data} value={c.data} closeOnSelect>
              {c.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function CommandMenu(props: {
  strategy: string;
  /** What a person calls it. */
  name?: string;
  commands: Commands;
  /** The strategy's own pill (take off), after the menu on a wide screen. */
  more?: ReactNode;
}) {
  const { strategy, commands } = props;
  const router = useRouter();
  const action = useAction();
  const [ask, setAsk] = useState<Press | null>(null);
  const now = useServerNow(commands.now);
  const menu = menuOf(commands.panel, commands.source === true);
  const noun = commands.source === true ? KIND.source : KIND.strategy;
  // A data source that declared no command has nothing to press: no menu at all.
  const empty = menu.defaults.length + menu.commands.length === 0;
  const described = new Map(
    [...menu.defaults, ...menu.commands].map((e) => [e.command, e.label] as const),
  );

  // Requests come newest first: the pill follows the newest press.
  const last = commands.requests[0] ?? null;
  const s = last === null ? null : stage(last, commands.holdSecs, now);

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

  // When a hold ends, read again; while a press waits for its outcome or its answer, read again
  // every few seconds.
  const holding = s?.kind === "held";
  const waiting =
    s?.kind === "waiting" ||
    (last !== null &&
      last.reply === null &&
      last.outcomes.supervisor?.outcome === "applied" &&
      now - Date.parse(last.outcomes.supervisor.at) < 60_000);
  const was = useRef(holding);
  useEffect(() => {
    if (was.current && !holding) void router.invalidate();
    was.current = holding;
  }, [holding, router]);
  useRefreshWhile(waiting ? "waiting" : "");

  const sign = (p: Press) =>
    action.run(
      "press",
      async (step) => {
        const r = await buildCommandRequest(strategy, p.command, p.data, p.text);
        const assertion = await passkeyOver(step, r.id);
        await submitCommandRequest({
          data: { request: r as unknown as { [key: string]: Json }, assertion },
        });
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

  const busy = action.busy || s?.kind === "held" || s?.kind === "waiting";
  const trigger = empty ? null : (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={action.busy}>
        <button
          type="button"
          className="group inline-flex h-10 items-center gap-1.5 rounded-full border border-border bg-card pr-4 pl-5 text-sm font-medium text-foreground outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
        >
          操作
          <ChevronDown aria-hidden className="size-4 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-48">
        {menu.defaults.map((e) => (
          <Entry key={e.command} e={e} onPress={setAsk} disabled={busy} />
        ))}
        {menu.commands.length > 0 && <DropdownMenuSeparator />}
        {menu.commands.map((e) => (
          <Entry key={e.command} e={e} onPress={setAsk} disabled={busy} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const pill =
    last !== null && s?.kind === "held" ? (
      <StatefulButton
        variant="secondary"
        {...action.button(`undo:${last.id}`)}
        onClick={() => void undo(last)}
      >
        撤销
        <span className="font-mono tabular-nums text-muted-foreground">{`${s.left} s`}</span>
      </StatefulButton>
    ) : s?.kind === "waiting" ? (
      <Button variant="secondary" disabled>
        {waitingWord(s.on, noun)}
      </Button>
    ) : null;

  // What the supervisor said became of the latest press, and the strategy's answer.
  const reply = last?.reply ?? null;
  const buttons = (reply?.inline_keyboard ?? []).flat();
  const outcome = last !== null && (
    <div className="flex flex-col items-center gap-2 md:items-end" data-testid="request-outcome">
      <p className="text-sm text-muted-foreground">{`${last.text}，${outcomeLine(last, now, noun)}`}</p>
      {reply?.text !== undefined && (
        <p className="text-sm" data-testid="command-reply">
          {reply.text}
        </p>
      )}
      {buttons.length > 0 && (
        <div className="flex flex-wrap justify-center gap-2 md:justify-end">
          {buttons.map((b) => (
            <Button
              key={b.callback_data}
              variant="secondary"
              disabled={busy}
              onClick={() =>
                setAsk(
                  pressOf(
                    { command: last.command, description: described.get(last.command) ?? "" },
                    b,
                  ),
                )
              }
            >
              {b.text}
            </Button>
          ))}
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* Wide: in the header, on the right. Phone: fixed above the navigation. */}
      <div className="hidden flex-col items-end gap-2 md:flex">
        <div className="flex items-center gap-3">
          {pill}
          {trigger}
          {props.more}
        </div>
        {outcome}
      </div>
      {/* Nothing to press and nothing pressed: no strip, and the page pads for none. */}
      {(!empty || last !== null) && (
        <div
          ref={strip}
          className="fixed inset-x-0 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4.5rem)] z-20 flex flex-col items-center gap-2 border-t border-border bg-background px-4 py-3 text-center md:hidden"
        >
          <div className="flex justify-center gap-3">
            {pill}
            {trigger}
          </div>
          {outcome}
        </div>
      )}
      {action.error !== null && ask === null && (
        <p className="text-sm text-destructive">{action.error}</p>
      )}

      <Dialog
        view={ask === null ? null : "press"}
        onClose={() => {
          action.dismiss();
          setAsk(null);
        }}
        busy={action.busy}
      >
        {ask !== null && (
          <DialogView
            title={`${ask.text}？`}
            error={action.errorOf("press")}
            actions={
              <>
                <Button variant="ghost" disabled={action.busy} onClick={() => setAsk(null)}>
                  取消
                </Button>
                <StatefulButton
                  variant="primary"
                  {...action.button("press")}
                  icon={<Fingerprint />}
                  onClick={() => void sign(ask)}
                >
                  用通行密钥确认
                </StatefulButton>
              </>
            }
          >
            <Rows narrow>
              <Row label={commands.source === true ? KIND.source : KIND.strategy}>
                {props.name ?? strategy}
              </Row>
              <Row label="命令">{ask.text}</Row>
            </Rows>
          </DialogView>
        )}
      </Dialog>
    </>
  );
}
