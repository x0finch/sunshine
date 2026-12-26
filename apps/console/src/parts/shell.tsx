import { useQuery } from "@tanstack/react-query";
import { Navigate, useRouter, useRouterState } from "@tanstack/react-router";
import { CircleStop, KeyRound, Radio } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { queries } from "@/api";
import { LiquidBar } from "@/liquid/bar";
import { useStateOf } from "@/machine";
import { goTo } from "@/moves";
import type { Place } from "@/places";
import { launched, start } from "@/begin";
import { ago } from "@/words";
import { About } from "./about";
import { Away } from "./away";
import { afterSetup, ConnectEngine } from "./connect";
import { LIFT, useAsk } from "./confirm";
import { Act, State, toDo } from "./frame";
import { NAV, Opening } from "./opening";
import { useSeen } from "./seen";

export function Shell({ children }: { children: ReactNode }) {
  const me = useQuery(queries.me);
  const state = useStateOf(start);
  // The page now drawn, not the address, which is ahead of it while one page gives way to another.
  const path = useRouterState({ select: (s) => s.matches.at(-1)?.pathname ?? "/" });
  const role = me.data?.role;
  const known = role !== undefined && role !== "anyone";
  const { data: board, isError: noBoard } = useQuery({ ...queries.board, enabled: known });
  const waiting = toDo(board);
  useEffect(() => {
    if (role === "anyone") start.send("SIGNED_OUT");
    else if (state === "leading") {
      if (path === "/") start.send("ARRIVED");
    } else if (state !== "asking" && state !== "unreachable") return;
    else if (known) {
      // Without the board nobody knows what waits: the overview says that the service is away.
      if (launched && !board && !noBoard) return;
      start.send("ANSWERED", {
        page_named: !launched,
        work_waits: role === "owner" && waiting > 0,
      });
    } else if (me.isError && state === "asking") start.send("NO_ANSWER");
  }, [state, role, known, board, noBoard, waiting, path, me.isError]);
  useEffect(() => {
    if (role === undefined || (known && !board)) return;
    // Only an app on the home screen has it, and only once it may notify.
    void navigator.setAppBadge?.(role === "owner" ? waiting : 0).catch(() => {});
  }, [role, known, board, waiting]);
  useEffect(() => {
    const look = () => document.documentElement.toggleAttribute("data-scrolled", scrollY > 4);
    look();
    addEventListener("scroll", look, { passive: true });
    return () => removeEventListener("scroll", look);
  }, []);
  if (state === "unreachable") return <Away again={() => start.send("AGAIN")} />;
  if (state !== "shown" || !me.data) return <Opening />;
  const owner = me.data.role === "owner";
  if (!owner && ["/people", "/keys"].includes(path)) return <Navigate to="/" replace />;
  const review = board?.versions.some((v) => decodeURIComponent(path) === `/versions/${v.id}`);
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
  const router = useRouter();
  return (
    <>
      <div aria-hidden className="veil-low" />
      <div className="bar">
        <LiquidBar
          label="主导航"
          at={at}
          go={(to) => goTo(router, at, to)}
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
