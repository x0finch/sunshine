// A strategy's own page in its frame, and what the platform keeps around it.
import { drawnLook, watchLook } from "@sunshine/kit/look";
import { label } from "@sunshine/shared/machine";
import { buttonsOf, inRange, paramsOf, type Manifest } from "@sunshine/strategy/package";
import type { StrategyRecord } from "@sunshine/shared/records";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { queries } from "@/api";
import { Running, useStateOf } from "@/machine";
import { FundsOf } from "./areas";
import { isAlone } from "@sunshine/signing/alone";
import { Button } from "./controls";
import { GrayRows } from "./opening";
import { Sandbox, type Hosted } from "./sandbox";
import type { Value } from "./value";

interface Given {
  s: StrategyRecord;
  manifest: Manifest;
  readOnly: boolean;
  /** Something of the console's lies over it: what it asks for now nobody would see coming. */
  covered: boolean;
  press: (name: string, input: Record<string, Value>) => void;
  /** Asks for several at once, as the page would have them. */
  set: (values: Record<string, Value>) => void;
  /** Under the page. */
  children?: ReactNode;
}

export function OwnPage(p: Given) {
  const html = useQuery(queries.html(p.s.version)).data?.html;
  return (
    <>
      <FundsOf s={p.s} hue={["bg-info", "text-info"]} />
      {typeof html === "string" ? (
        <Framed key={p.s.version} {...p} html={html} />
      ) : (
        <div className="pt-3">
          <GrayRows />
        </div>
      )}
      {p.children}
    </>
  );
}

/** The course of a strategy's figures, as its page asks for it; of none there is none. A figure of
 * numbers is drawn from one an hour; one that holds anything else has every value of the last week. */
export function useHistory(strategy: string | null, manifest: Manifest): Hosted["history"] {
  const client = useQueryClient();
  return async (field, days) => {
    if (strategy === null || !manifest.state[field]?.history) return [];
    const metrics = await client.fetchQuery(queries.metrics(strategy, days));
    const line = metrics[field];
    if (line) return line.at.map((at, i) => ({ at, value: line.value[i]! }));
    const every = await client.fetchQuery(queries.points(strategy, field, Math.min(days, 7)));
    return every;
  };
}

/** What a strategy's page may ask the console for, as the strategy that runs has it. */
function Framed(p: Given & { html: string }) {
  const { s, manifest } = p;
  const history = useHistory(s.id, manifest);
  return (
    <PageFrame
      id={s.id}
      html={p.html}
      state={{ ...s.report, ...s.params }}
      history={history}
      dispatch={(name, input) => {
        if (p.readOnly || p.covered) return;
        const of = name === "set" ? paramsOf(manifest) : buttonsOf(manifest)[name]?.input;
        const given = Object.entries(input);
        if (!of || !given.every(([k, v]) => Object.hasOwn(of, k) && inRange(of[k]!, v))) return;
        if (name !== "set") p.press(name, input);
        else if (given.length) p.set(input);
      }}
    />
  );
}

/** A page of a strategy's in its frame, drawn from the state it is given. `id`: under which name it
 * is remembered that the page hung; null where nobody is to know, as for one only looked at. */
export function PageFrame(
  p: Pick<Hosted, "id" | "history" | "dispatch"> & { html: string; state: object },
) {
  const { id, html } = p;
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<Sandbox | null>(null);
  const [view] = useState(() => new Running("strategyView"));
  const at = useStateOf(view);
  const [height, setHeight] = useState(0);
  // The same object for as long as it says the same: the page is told only of what changed.
  const said = JSON.stringify(p.state);
  const state = useMemo(() => JSON.parse(said) as Record<string, unknown>, [said]);
  const look = useSyncExternalStore(watchLook, drawnLook);

  const now = useRef<Pick<Hosted, "dispatch" | "history" | "state">>(null!);
  useLayoutEffect(() => {
    now.current = { state, history: p.history, dispatch: p.dispatch };
  });
  useEffect(() => {
    const it = new Sandbox(
      box.current!,
      {
        id,
        page: html,
        state: now.current.state,
        height: setHeight,
        history: (...a) => now.current.history(...a),
        dispatch: (...a) => now.current.dispatch(...a),
      },
      view,
    );
    host.current = it;
    return () => it.leave();
  }, [id, html, view]);
  useEffect(() => host.current?.shows(state), [state]);
  useEffect(() => host.current?.redraw(), [look]);

  const shut = ["held", "failed", "aside"].includes(at);
  return (
    <section aria-label="策略自己的页面" className="pt-3">
      {(at === "opening" || at === "starting") && <GrayRows />}
      <div
        ref={box}
        className="overflow-hidden [&>iframe]:h-full"
        style={{ height: at === "running" ? height : 0 }}
      />
      {shut && (
        <div className="flex items-center justify-between gap-4 px-5 py-4 text-[0.9375rem]">
          <span role="status" className={at === "aside" ? "text-dim" : "text-warning"}>
            {label("strategyView", at)}
          </span>
          <Button variant="secondary" onClick={() => view.send("OPEN", { keyOpen: isAlone() })}>
            {at === "failed" ? "再试一次" : "打开"}
          </Button>
        </div>
      )}
    </section>
  );
}
