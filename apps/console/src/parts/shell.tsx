import { Button } from "@sunshine/kit/button";
import { useQuery } from "@tanstack/react-query";
import { Navigate, useNavigate, useRouterState } from "@tanstack/react-router";
import { Bell, CircleStop, House, Inbox, KeyRound, Radio, Settings } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { queries } from "@/api";
import { LiquidBar } from "@/liquid/bar";
import { ago } from "@/words";
import { About } from "./about";
import { afterSetup, ConnectEngine } from "./connect";
import { LIFT, useAsk } from "./confirm";
import { Act, State, toDo } from "./frame";
import { useNewVersion } from "./fresh";
import { useSeen } from "./seen";

/** Four places, each with its name, none behind another: a bar is for going, not for doing. */
const NAV = [
  ["/orders", "审批", Inbox],
  ["/", "总览", House],
  ["/notices", "通知", Bell],
  ["/settings", "设置", Settings],
] as const;
type Place = (typeof NAV)[number][0];

export function Shell({ children }: { children: ReactNode }) {
  const me = useQuery(queries.me);
  useNewVersion();
  // The page now drawn, not the address, which is ahead of it while one page gives way to another.
  const path = useRouterState({ select: (s) => s.matches.at(-1)?.pathname ?? "/" });
  const known = me.data !== undefined && me.data.role !== "anyone";
  const { data: board } = useQuery({ ...queries.board, enabled: known });
  useEffect(() => {
    const look = () => document.documentElement.toggleAttribute("data-scrolled", scrollY > 4);
    look();
    addEventListener("scroll", look, { passive: true });
    return () => removeEventListener("scroll", look);
  }, []);
  // Once it is known who this is, an outage is said on the page and does not replace it.
  if (me.error && !me.data)
    return (
      <div className="flex min-h-svh flex-col items-center justify-center gap-4 p-6 text-sm">
        <p role="alert" className="text-muted-foreground">
          {me.error.message}
        </p>
        <Button variant="secondary" disabled={me.isFetching} onClick={() => void me.refetch()}>
          重试
        </Button>
      </div>
    );
  if (!me.data) return null;
  if (me.data.role === "anyone")
    return me.data.setup ? (
      <Navigate to="/setup" replace />
    ) : (
      <Navigate to="/login" search={{ then: path }} replace />
    );
  const owner = me.data.role === "owner";
  if (!owner && ["/people", "/keys"].includes(path)) return <Navigate to="/" replace />;
  const review = [...(board?.versions ?? []), ...(board?.venues ?? [])].some(
    (v) => decodeURIComponent(path) === `/versions/${v.id}`,
  );
  const at: Place =
    path.startsWith("/orders") || review
      ? "/orders"
      : ["/settings", "/keys", "/people"].includes(path)
        ? "/settings"
        : path === "/notices"
          ? "/notices"
          : "/";
  return (
    <div className="min-h-svh">
      {children}
      <Whole owner={owner} />
      <Bar at={at} />
    </div>
  );
}

/** What is wrong with the whole of it: only the worst is said. */
function Whole({ owner }: { owner: boolean }) {
  const { data, error } = useQuery(queries.board);
  const ask = useAsk();
  const [connect, setConnect] = useState<"first" | "again" | null>(null);
  useEffect(() => {
    if (!afterSetup.yes) return;
    afterSetup.yes = false;
    // oxlint-disable-next-line react/set-state-in-effect
    setConnect("first");
  }, []);
  const [about, setAbout] = useState(false);
  const seen = data?.link.last_seen;
  const state =
    data?.engine?.stop === "stopped" ? (
      <State icon={CircleStop} bad onClick={owner ? () => ask(LIFT) : undefined}>
        紧急停止中
      </State>
    ) : data?.stopping ? (
      <State icon={CircleStop} bad>
        已按下紧急停止，等引擎恢复
      </State>
    ) : error ? (
      <State icon={Radio}>连不上服务</State>
    ) : owner && data && !data.knows_owner ? (
      <Act whole icon={KeyRound} onClick={() => setConnect("again")}>
        连接引擎
      </Act>
    ) : data?.link.state === "offline" ? (
      <State icon={Radio} onClick={() => setAbout(true)}>
        {seen ? `引擎离线，${ago(seen)}连接过` : "引擎还没有连接过"}
      </State>
    ) : null;
  return (
    <>
      {state}
      {owner && (
        <ConnectEngine
          open={connect !== null}
          first={connect === "first"}
          onClose={() => setConnect(null)}
        />
      )}
      <About open={about} onClose={() => setAbout(false)} />
    </>
  );
}

const Count = ({ n }: { n: number }) => (
  <b className="absolute -top-1.5 left-3 min-w-[1.0625rem] rounded-full bg-new px-1 text-center text-[0.6875rem] leading-[1.0625rem] font-semibold text-white tabular-nums">
    {n}
  </b>
);

function Bar({ at }: { at: Place }) {
  const waiting = toDo(useQuery(queries.board).data);
  const { news } = useSeen();
  const go = useNavigate();
  return (
    <>
      <div aria-hidden className="veil-low" />
      <div className="fixed inset-x-0 bottom-(--low) z-30 mx-auto flex max-w-md items-center gap-2.5 px-[1.3125rem]">
        <LiquidBar
          label="主导航"
          at={at}
          go={(to) => void go({ to })}
          items={NAV.map(([to, text, Icon]) => ({
            to,
            text,
            icon: (
              <span className="relative flex">
                <Icon strokeWidth={1.9} className="size-[1.375rem]" />
                {to === "/orders" && waiting > 0 && <Count n={waiting} />}
                {to === "/notices" && news > 0 && (
                  <i className="absolute -top-0.5 -right-0.5 size-[0.5625rem] rounded-full bg-new ring-2 ring-glass" />
                )}
              </span>
            ),
          }))}
        />
        {/* A page may put one thing to do here (`Beside`). */}
        <div id="beside" className="flex empty:hidden" />
      </div>
    </>
  );
}
