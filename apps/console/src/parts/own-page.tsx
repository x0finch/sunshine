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
import { Label } from "./frame";
import { GrayRows } from "./opening";
import { Sandbox, type Hosted } from "./sandbox";
import { SettingOf, type Value } from "./value";

interface Given {
  s: StrategyRecord;
  manifest: Manifest;
  readOnly: boolean;
  /** Something of the console's lies over it: what it asks for now nobody would see coming. */
  covered: boolean;
  press: (name: string, input: Record<string, Value>) => void;
  /** Asks for several at once, as the page would have them. */
  set: (values: Record<string, Value>) => void;
  change: (name: string, value: Value) => void;
  /** Between the page and the settings. */
  children?: ReactNode;
}

export function OwnPage(p: Given) {
  const html = useQuery(queries.html(p.s.version)).data?.html;
  const params = Object.entries(paramsOf(p.manifest));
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
      {params.length > 0 && (
        <section>
          <Label>参数</Label>
          {params.map(([name, param]) => (
            <SettingOf
              key={name}
              p={param}
              was={p.s.params[name] ?? param.default}
              change={(v) => p.change(name, v)}
              readOnly={p.readOnly}
            />
          ))}
        </section>
      )}
    </>
  );
}

function Framed(p: Given & { html: string }) {
  const { s, manifest, html } = p;
  const client = useQueryClient();
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<Sandbox | null>(null);
  const [view] = useState(() => new Running("strategyView"));
  const at = useStateOf(view);
  const [height, setHeight] = useState(0);
  const said = JSON.stringify({ ...s.report, ...s.params });
  const state = useMemo(() => JSON.parse(said) as Record<string, unknown>, [said]);
  const look = useSyncExternalStore(watchLook, drawnLook);

  const now = useRef<Pick<Hosted, "dispatch" | "history" | "state">>(null!);
  useLayoutEffect(() => {
    now.current = {
      state,
      history: async (field, days) => {
        if (!manifest.state[field]?.history) return [];
        const line = (await client.fetchQuery(queries.metrics(s.id, days)))[field];
        return line ? line.at.map((at, i) => ({ at, value: line.value[i]! })) : [];
      },
      dispatch: (name, input) => {
        if (p.readOnly || p.covered) return;
        const of = name === "set" ? paramsOf(manifest) : buttonsOf(manifest)[name]?.input;
        const given = Object.entries(input);
        if (!of || !given.every(([k, v]) => Object.hasOwn(of, k) && inRange(of[k]!, v))) return;
        if (name !== "set") p.press(name, input);
        else if (given.length) p.set(input);
      },
    };
  });
  useEffect(() => {
    const it = new Sandbox(
      box.current!,
      {
        id: s.id,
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
  }, [s.id, html, view]);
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
      {at === "running" && (
        <p className="px-5 pt-2 text-[0.8125rem] leading-5 text-dim">
          以上是策略自己说的，平台没有核对
        </p>
      )}
    </section>
  );
}
