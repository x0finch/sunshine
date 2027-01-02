// What the owner does with a strategy, in one sheet: its first page lists it, and whatever is chosen
// there is a page under it. Nothing opens over the sheet.
import { cn } from "@sunshine/kit/utils";
import { label } from "@sunshine/shared/machine";
import { numbered } from "@sunshine/shared/versions";
import type { Keys } from "@sunshine/shared/requests";
import type { StrategyPage as Data } from "@sunshine/shared/views";
import {
  buttonsOf,
  keysOf,
  manifestIn,
  paramsOf,
  refreshes,
  type Manifest,
} from "@sunshine/strategy/package";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  CirclePause,
  CirclePlay,
  GitBranch,
  Hand,
  History,
  KeyRound,
  Power,
  RefreshCw,
  ScrollText,
  SlidersHorizontal,
} from "lucide-react";
import { useDeferredValue, useState, type ReactNode } from "react";
import { queries } from "@/api";
import { ago } from "@/words";
import { isAsking, Said, useQuestion, useQuestionPage, type Ask } from "./confirm";
import { Label, Parts, Row } from "./frame";
import { KeyPicker, needed, useUsable } from "./keys";
import { GrayRows } from "./opening";
import { Moved } from "./rows";
import { Act, Acts, Do, Sheet } from "./sheet";
import { SettingOf, type Value } from "./value";

export const PAGES = ["menu", "params", "keys", "versions", "logs"] as const;
export type Page = (typeof PAGES)[number];
const NAMES: Record<Page, string> = {
  ...{ menu: "", params: "参数", keys: "更换密钥", versions: "历史版本", logs: "日志" },
};

interface Given {
  id: string;
  page: Page;
  to: (page?: Page) => void;
  data: Data;
  manifest: Manifest;
  owner: boolean;
  /** Nothing of it can be changed: a viewer looks, or it is off. */
  readOnly: boolean;
  /** The question a button of it, or one of the platform's, asks. */
  asks: (name: string) => Ask;
}

export function StrategyMenu(p: Given) {
  const { id, page, to, data, manifest, owner } = p;
  const s = data.strategy;
  const question = useQuestion();
  const asked = useQuestionPage(question);
  // Not while the passkey is asked for. With nothing asked there is nothing to take back.
  const free = (): boolean => question.ask === null || question.close();
  const close = () => {
    if (free()) to();
  };
  // A question chosen from the list is a page under it; one asked where it was chosen stays there.
  const under = question.ask !== null && !question.ask.asked ? asked : null;
  const ask = (name: string) => question.start(p.asks(name));
  const go = useNavigate();

  const params = Object.entries(paramsOf(manifest));
  const buttons = p.readOnly ? [] : Object.entries(buttonsOf(manifest));
  const paused = s?.opens === "paused";
  const [picked, pick] = useState<Keys>(s?.keys ?? {});
  const { keys, missing } = needed(manifest, useUsable(picked, owner));
  const same = keysOf(manifest).every((secret) => keys[secret] === s?.keys[secret]);
  const busy = isAsking(question);
  /** What was chosen on the page of parameters and is not signed yet. */
  const [chosen, choose] = useState<Record<string, Value>>({});
  const now = (name: string): Value => s?.params[name] ?? paramsOf(manifest)[name]!.default;
  const changed = Object.keys(chosen).length > 0;

  const pages: Record<Page, { children: ReactNode; foot?: ReactNode }> = {
    menu: {
      children: (
        <>
          <Acts>
            {buttons.map(([name, b]) => (
              <Act key={name} icon={Hand} danger={b.danger} onClick={() => ask(name)}>
                {b.label}
              </Act>
            ))}
            {s && params.length > 0 && (
              <Act icon={SlidersHorizontal} shows onClick={() => to("params")}>
                参数
              </Act>
            )}
          </Acts>
          <Acts>
            {owner && s && s.state !== "off" && refreshes(manifest).length > 0 && (
              <Act icon={RefreshCw} onClick={() => ask("callNow")}>
                刷新
              </Act>
            )}
            {owner && s?.trades && s.state !== "off" && (
              <Act
                icon={paused ? CirclePlay : CirclePause}
                onClick={() => ask(paused ? "resumeOpen" : "pauseOpen")}
              >
                {paused ? "恢复开仓" : "暂停开仓"}
              </Act>
            )}
            {owner && s && (
              <Act icon={KeyRound} shows onClick={() => to("keys")}>
                更换密钥
              </Act>
            )}
            <Act icon={History} shows onClick={() => void go({ to: "/runs/$id", params: { id } })}>
              运行记录
            </Act>
            <Act icon={GitBranch} shows onClick={() => to("versions")}>
              历史版本
            </Act>
            {owner && (
              <Act icon={ScrollText} shows onClick={() => to("logs")}>
                日志
              </Act>
            )}
          </Acts>
          <Acts>
            {owner && s && s.state === "off" && (
              <Act icon={Power} onClick={() => ask("start")}>
                重新上线
              </Act>
            )}
            {owner && s && s.state !== "off" && (
              <Act icon={Power} danger onClick={() => ask("takeOff")}>
                下线
              </Act>
            )}
          </Acts>
        </>
      ),
    },
    params: {
      children: s && (
        <>
          <div className="-mx-5">
            {params.map(([name, param]) => (
              <SettingOf
                key={name}
                p={param}
                was={chosen[name] ?? now(name)}
                still={Object.hasOwn(chosen, name) ? now(name) : undefined}
                // Chosen, it is only chosen, and its line says what changes: one signature beneath
                // takes all that were chosen.
                change={(value: Value) => {
                  const { [name]: _, ...rest } = chosen;
                  choose(value === now(name) ? rest : { ...rest, [name]: value });
                }}
                readOnly={p.readOnly || busy}
              />
            ))}
          </div>
        </>
      ),
      foot: s && changed && (
        <>
          <Do
            signs
            disabled={busy}
            onClick={() =>
              question.start({
                title: "参数",
                button: "签名确认",
                wish: { kind: "setParams", target: s.id, params: chosen },
                done: `${manifest.name} 参数已修改`,
                then: () => choose({}),
                asked: true,
              })
            }
          >
            {busy ? label("confirmDialog", question.state) : "确认"}
          </Do>
          <Do second disabled={busy} onClick={() => choose({})}>
            重置
          </Do>
        </>
      ),
    },
    keys: {
      children: (
        <>
          <KeyPicker manifest={manifest} value={keys} set={pick} />
          <Said q={question} />
        </>
      ),
      foot: s && (
        <Do
          signs
          disabled={same || !!missing || busy}
          onClick={() =>
            question.start({
              title: "更换密钥",
              button: "更换",
              wish: { kind: "setKeys", target: s.id, keys },
              done: `${s.name} 已更换密钥`,
              asked: true,
            })
          }
        >
          {busy ? label("confirmDialog", question.state) : "更换"}
        </Do>
      ),
    },
    versions: { children: <Versions data={data} /> },
    logs: { children: <Logs id={id} /> },
  };
  // A page under the list first comes as gray rows under its name, so that it moves at once: what it
  // holds takes a moment to make, and follows without holding the move up.
  const made = useDeferredValue(page);
  const waits = made !== page && page !== "menu";
  const leaf = waits
    ? {
        children: (
          <div className="-mx-6">
            <GrayRows />
          </div>
        ),
      }
    : pages[page];
  if (under)
    return (
      <Sheet
        open
        onClose={close}
        {...under}
        page={{ name: `ask ${question.ask!.nth}`, depth: 2 }}
        back={() => void question.close()}
      />
    );
  return (
    <Sheet
      open
      onClose={close}
      title={NAMES[page] || manifest.name}
      page={{ name: page, depth: page === "menu" ? 0 : 1 }}
      back={page === "menu" ? undefined : () => free() && to("menu")}
      {...leaf}
    />
  );
}

const VERSION_TONE: Record<string, string> = { current: "text-gain", submitted: "text-warning" };
/** Only what ran: a draft waits among the approvals, and is forgotten once another was chosen. */
const released = (v: Data["versions"][number]): boolean => v.release !== null;
function Versions({ data }: { data: Data }) {
  const params = data.manifest ? paramsOf(manifestIn(data.manifest)) : {};
  const funds = data.strategy?.funds;
  return (
    <div className="-mx-6">
      {data.versions.filter(released).map((v) => (
        <Row
          key={v.id}
          to={`/versions/${encodeURIComponent(v.id)}`}
          dim={!["current", "submitted"].includes(v.state)}
          title={v.note}
          under={
            <Parts>
              <span>{numbered(v)}</span>
              <span className={VERSION_TONE[v.state]}>{label("packageVersion", v.state)}</span>
              <span>{v.author}</span>
              {v.result !== null && funds && <Moved n={v.result} funds={funds} />}
            </Parts>
          }
          end={ago(v.createdAt)}
        />
      ))}
      {data.params.length > 0 && <Label>改过的参数</Label>}
      {data.params.map((p) => (
        <Row
          key={p.at + p.name}
          title={`${params[p.name]?.label ?? p.name} 改成 ${String(p.value)}${params[p.name]?.unit ?? ""}`}
          under={ago(p.at)}
        />
      ))}
    </div>
  );
}

function Logs({ id }: { id: string }) {
  const { data } = useQuery(queries.logs(id));
  return (
    <>
      {data?.length === 0 && <p className="text-dim">还没有</p>}
      <ol className="font-mono text-xs leading-5">
        {data?.map((l, i) => (
          <li key={`${l.at}-${data.length - i}`} className="py-2">
            <span className="block font-sans text-faint">{ago(l.at)}</span>
            <pre
              className={cn(
                "wrap-anywhere whitespace-pre-wrap",
                l.level === "error" && "text-destructive",
              )}
            >
              {l.text}
            </pre>
          </li>
        ))}
      </ol>
    </>
  );
}
