import { Mark } from "@sunshine/kit/mark";
import { label } from "@sunshine/shared/machine";
import { numbered } from "@sunshine/shared/versions";
import { manifestIn, PAGE, paramsOf, samplesIn, type Manifest } from "@sunshine/strategy/package";
import { added, permissionsOf, type Permission } from "@sunshine/strategy/permissions";
import type { StrategyRecord } from "@sunshine/shared/records";
import type { VersionPage } from "@sunshine/shared/views";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Ban, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { queries, useOwner } from "@/api";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from "@/glass/glass-dialog";
import { GlassTabs } from "@/glass/glass-tabs";
import { Code } from "@/parts/code";
import { useAsk, useQuestion } from "@/parts/confirm";
import { Button, Pick } from "@/parts/controls";
import { KeyPicker, needed, NO_KEYS, useUsable } from "@/parts/keys";
import {
  ActPlace,
  Failed,
  Item,
  Label,
  Loading,
  Long,
  Parts,
  SIGNABLE,
  Step,
  Steps,
  Thing,
  Warn,
} from "@/parts/frame";
import { useEach } from "@/machine";
import { toast, underMessage } from "@/parts/toast";
import { story } from "@/words";
import { GrayRows } from "@/parts/opening";
import { PageFrame, useHistory } from "@/parts/own-page";
import { Why } from "@/parts/sheet";
import { SlideToSign } from "@/parts/slide";

export const Route = createFileRoute("/versions/$id")({
  loader: ({ context: { client }, params: { id } }) =>
    void client.prefetchQuery(queries.version(id)),
  component: Version,
});

function Version() {
  const { id } = Route.useParams();
  const { data, error } = useQuery(queries.version(id));
  const waiting = useQuery(queries.board).data?.versions;
  const reviewed = useQuery({ ...queries.reviewed, enabled: false }).data;
  if (error && !data) return <Failed error={error} />;
  if (data) return <Shown key={id} data={data} />;
  const v = [...(waiting ?? []), ...(reviewed ?? [])].find((v) => v.id === id);
  if (!v) return <Loading title="版本" back="/orders" />;
  return (
    <Thing of="code" no={`${v.name} ${numbered(v)}`} title={v.note} back="/orders">
      {/* What the list said of it stands where the page will say it. */}
      {v.state !== "submitted" && (
        <div className={SAID}>
          <Stands state={v.state} />
        </div>
      )}
      <GrayRows />
    </Thing>
  );
}

const SAID = "px-5 pt-3.5 text-[0.9375rem] leading-6 wrap-anywhere";
/** How a version that is no longer waiting stands. */
const Stands = ({ state }: { state: string }) => (
  <p role="status" className="flex items-center gap-2">
    <Mark state={state} />
    {label("packageVersion", state)}
  </p>
);

const manifestOf = (files: Record<string, string>) =>
  manifestIn(JSON.parse(files["manifest.json"]!));

/** What the owner is asked to let it do, in the platform's words; why, in the strategy's. */
const Permissions = ({ list, more }: { list: Permission[]; more?: boolean }) => (
  <ul className="px-5 text-[0.9375rem] leading-6">
    {list.map((p) => (
      <li key={p.says} className="py-1.5">
        <span className={more ? "wrap-anywhere text-warning" : "wrap-anywhere"}>
          {more && "多了："}
          {p.says}
        </span>
        {[
          ...(p.changes ? ["不只是读"] : []),
          ...p.more,
          ...(p.why ? [`策略说：${p.why}`] : []),
        ].map((line) => (
          <span key={line} className="block text-[0.8125rem] leading-5 wrap-anywhere text-dim">
            {line}
          </span>
        ))}
      </li>
    ))}
    {!list.length && <li className="py-1.5 text-dim">什么都不读，也不下单</li>}
  </ul>
);

/** In a line, what kind of change it is. That only the page differs is the engine's word for it,
 * which compared the files byte by byte. */
export function changeOf({ version: v, files, against }: VersionPage): string {
  if (!against) return "这是第一个版本";
  if (v.display) return "只改了展示，交易代码和权限都没有变";
  const code = files["strategy.ts"] !== against.files["strategy.ts"];
  return code ? "改了交易代码" : "交易代码没有变，改了清单";
}

/** The one the page is drawn from where it is looked at before it runs: what the strategy has now, or
 * one of the states its author made up. */
type Drawn = readonly [id: string, name: string, state: Record<string, unknown>];
export function drawnFrom(files: Record<string, string>, m: Manifest, s?: StrategyRecord): Drawn[] {
  const params = Object.entries(paramsOf(m)).map(([name, p]) => [name, p.default]);
  const defaults: Record<string, unknown> = Object.fromEntries(params);
  // One that never worked has nothing to show. Its page is then drawn from nothing but what its
  // author made up: the parameters alone are no state it would ever be given.
  const real: Drawn[] =
    s && Object.keys(s.report).length
      ? [["real", "真实数据", { ...defaults, ...s.report, ...s.params }]]
      : [];
  const made = samplesIn(files).map(({ name, state }, i): Drawn => [
    `sample ${i}`,
    `示例：${name}`,
    { ...defaults, ...state },
  ]);
  return [...real, ...made];
}

const VIEWS = [
  { value: "preview", label: "预览" },
  { value: "code", label: "代码" },
] as const;
type View = (typeof VIEWS)[number]["value"];

/** The version looked at: as its page would stand there, or as its files. */
function Look(p: {
  data: VersionPage;
  manifest: Manifest;
  strategy?: StrategyRecord;
  children: ReactNode;
}) {
  const { data, manifest, strategy } = p;
  const html = useQuery(queries.html(data.version.id)).data?.html;
  const history = useHistory(strategy?.id ?? null, manifest);
  const [view, setView] = useState<View>("preview");
  // What it has now is read where the strategy's own page reads it: the list of all leaves it out.
  const own = useQuery({ ...queries.strategy(data.version.package), enabled: !!strategy }).data;
  const from = drawnFrom(data.files, manifest, own?.strategy ?? undefined);
  const [picked, pick] = useState("");
  const drawn = from.find(([id]) => id === picked) ?? from[0];
  const reading = !!strategy && own === undefined;
  // One of a time with other rules brings no page, and one that never worked and came without a
  // made-up state has nothing to draw it from: its files are all there is to look at.
  if (html === null || (!reading && drawn === undefined)) return p.children;
  return (
    <>
      <div className="flex min-h-11 items-center justify-between gap-3 pt-6 pr-4 pb-3 pl-5">
        <GlassTabs
          aria-label="看什么"
          size="lg"
          value={view}
          onValueChange={setView}
          options={VIEWS}
        />
        {view === "preview" && drawn !== undefined && from.length > 1 && (
          <Pick
            label="用哪份数据"
            value={drawn[0]}
            items={from.map(([id, name]) => [id, name] as const)}
            set={pick}
          />
        )}
      </div>
      {view === "code" ? (
        p.children
      ) : html === undefined || drawn === undefined ? (
        <GrayRows />
      ) : (
        // Only looked at: what it asks for is asked of nobody.
        <PageFrame id={null} html={html} state={drawn[2]} history={history} dispatch={() => {}} />
      )}
    </>
  );
}

/** What is done about a draft handed in after the one looked at (`newerDraft`). The owner approves
 * the one he looks at, so nothing changes under him: he is asked once, and a button stays. */
function Newer(p: {
  to: VersionPage["version"] | undefined;
  busy: boolean;
  open: (to: VersionPage["version"]) => void;
}) {
  const { state, send } = useEach("newerDraft");
  const asked = useRef<HTMLSpanElement>(null);
  const id = p.to?.id;
  // It is there from when the page opens, so that it knows what was there then.
  const [first] = useState(id);
  // One that was there when the page opened is no news; while something is signed, nobody is asked.
  useEffect(() => {
    if (id === undefined) return;
    if (id === first) send("FOUND");
    else if (!p.busy) send("ARRIVED");
  }, [id, first, p.busy, send]);
  if (!p.to) return null;
  const { to } = p;
  const go = () => {
    if (send("GO")) p.open(to);
  };
  return (
    <>
      {state === "putOff" && (
        <Warn
          right={
            <Button size="sm" onClick={go}>
              去看
            </Button>
          }
        >
          有更新：{numbered(to)}
        </Warn>
      )}
      <GlassDialog open={state === "asking"} onOpenChange={(open) => !open && send("LATER")}>
        {/* It comes by itself, under no finger, and whatever glass takes the focus then is ringed: a
            button would look chosen, the pane framed. The question takes it, which is plain words. */}
        <GlassDialogContent
          className="w-[min(20rem,calc(100%-2rem))]!"
          initialFocus={() => asked.current}
        >
          <GlassDialogTitle>
            <span ref={asked} tabIndex={-1} className="outline-none">
              有新的一稿，要刷新吗？
            </span>
          </GlassDialogTitle>
          <GlassDialogDescription>
            {/* As a row of a list says it: what it is, and beneath that which one and whose. */}
            <span className="block">{to.note}</span>
            <span className="mt-1.5 block text-[0.8125rem]">
              <Parts>
                <span>{numbered(to)}</span>
                <Long>{to.author}</Long>
              </Parts>
            </span>
          </GlassDialogDescription>
          <GlassDialogFooter>
            <Button variant="secondary" size="lg" className="flex-1" onClick={() => send("LATER")}>
              不刷新
            </Button>
            <Button size="lg" className="flex-1" onClick={go}>
              刷新
            </Button>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
    </>
  );
}

function Shown({ data: now }: { data: VersionPage }) {
  const board = useQuery(queries.board).data;
  const owner = useOwner();
  const ask = useAsk();
  const question = useQuestion();
  const go = useNavigate();
  // What is decided on stands as it was when the owner slid, until the page gives way: the engine
  // puts a draft on before its answer is here, and the page would be drawn for a moment as that of
  // a version, with other words and other parts, under the very finger that approved a draft.
  const [decided, decide] = useState<VersionPage | null>(null);
  const data = decided ?? now;
  const { version: v, against } = data;
  // Their pages come apart, and are part of what is read here.
  const page = useQuery(queries.html(v.id)).data?.html;
  const other = useQuery({ ...queries.html(against?.id ?? ""), enabled: against !== null }).data
    ?.html;
  const whole = (files: Record<string, string>, html: string | null | undefined) =>
    typeof html === "string" ? { ...files, [PAGE]: html } : files;
  const files = whole(data.files, page);
  const before = against && whole(against.files, other);
  const pages = page !== undefined && (against === null || other !== undefined);
  const strategy = board?.strategies.find((s) => s.id === v.package);
  const manifest = manifestOf(data.files);
  const more = against ? added(manifest, manifestOf(against.files)) : [];
  const [chosen, choose] = useState<typeof NO_KEYS | null>(null);
  const had = strategy?.keys ?? NO_KEYS;
  const { keys, missing } = needed(manifest, useUsable(chosen ?? had, owner));
  // Those it runs with go on with it; they are chosen where it has none yet, or one is gone.
  const kept = needed(manifest, useUsable(had, owner));
  const picks = chosen !== null || kept.missing !== "";
  const name = manifest.name;
  const called = `${name} ${numbered(v)}`;
  const submitted = v.state === "submitted";
  const mine = owner && (submitted || v.state === "retired");
  // Another version of its code takes back what it asked for and nobody signed yet.
  const unsigned = board?.orders.filter(
    (o) => o.strategy === v.package && SIGNABLE.includes(o.state),
  );
  const voids = submitted && !v.display ? (unsigned?.length ?? 0) : 0;

  const change = async (kind: "approve" | "rollBack") => {
    const said = {
      title: `${kind === "approve" ? "批准" : "回退到"} ${called}`,
      button: "",
      wish:
        kind === "approve"
          ? ({ kind, target: v.id, hash: v.hash, keys } as const)
          : ({ kind, target: v.id, hash: v.hash } as const),
      done: `${called} 已生效`,
      // What runs now stands for the draft that was decided on: it takes the place at once, under
      // the message and its ripple, and there is no way back to a page whose question is answered.
      then: () =>
        underMessage(
          () => void go({ to: "/strategies/$id", params: { id: v.package }, replace: true }),
        ),
    };
    decide(data);
    question.start(said);
    let done = false;
    try {
      done = await question.go(said);
    } finally {
      // Nothing came of it: the page is again what there is now.
      if (!done) decide(null);
    }
    if (!done) throw new Error("not put on");
  };
  const drop = (kind: "rejectVersion" | "ban") => {
    const title = `${kind === "ban" ? "禁用" : "拒绝"} ${called}？`;
    const done = `${called} ${kind === "ban" ? "已禁用" : "已拒绝"}`;
    if (kind === "ban")
      return ask({ title, button: "禁用", danger: true, wish: { kind, target: v.id }, done });
    ask({
      ...{ title, button: "拒绝", danger: true, done },
      wish: { kind, target: v.id, reason: "" },
      text: {
        label: `告诉 ${v.author} 原因`,
        into: (reason) => ({ kind, target: v.id, reason }),
      },
    });
  };
  // What happened, the last first: the drafts that wait, each with its author's line, and what
  // became of this one.
  const handedIn = (v.release === null ? data.drafts : [v]).map((d) => ({
    key: d.id,
    at: d.createdAt,
    step: {
      ...{ who: d.author, did: "提交了", note: d.note },
      what: d.state === "rejected" ? `${numbered(d)}，已拒绝` : numbered(d),
      to: d.id === v.id ? undefined : `/versions/${encodeURIComponent(d.id)}`,
    },
  }));
  const became = data.steps.map((t) => {
    const [who, what] = story(t, owner);
    return { key: `step ${t.seq}`, at: t.at, step: { who, what: `${what}${numbered(v)}` } };
  });
  const happened = [...handedIn, ...became].sort((a, b) => b.at.localeCompare(a.at));
  // The last of those handed in after it that still wait.
  const newer = data.drafts.findLast((d) => d.n > v.n && d.state === "submitted");
  const back = strategy && !submitted ? `/strategies/${strategy.id}` : "/orders";
  const stands = v.blocked || (picks ? missing : "");
  return (
    <>
      <Thing
        of="code"
        no={called}
        title={v.note}
        back={back}
        above={
          <Newer
            to={newer}
            busy={question.ask !== null}
            // It stands for the one looked at, at once: the message says so, and its ripple is the move.
            open={(to) => {
              toast.success(`已换到${numbered(to)}`);
              underMessage(
                () => void go({ to: "/versions/$id", params: { id: to.id }, replace: true }),
              );
            }}
          />
        }
        more={
          mine && (
            <Item
              icon={submitted ? X : Ban}
              danger
              onSelect={() => drop(submitted ? "rejectVersion" : "ban")}
            >
              {submitted ? "拒绝这一稿" : "禁用这个版本"}
            </Item>
          )
        }
      >
        <div className={SAID}>
          {submitted ? <p>{changeOf(data)}</p> : <Stands state={v.state} />}
          {data.reason && <p className="text-muted-foreground">你说：{data.reason}</p>}
          {voids > 0 && <p className="text-warning">{voids} 张待签名的单会作废</p>}
          {v.dropped.length > 0 && (
            <p className="text-warning">
              {v.dropped.join("、")} 会变回默认值，现在的值超出了新范围
            </p>
          )}
          {v.blocked && <p className="text-warning">{v.blocked}</p>}
          {submitted && data.failed && <p className="text-loss">没有换上：{data.failed}</p>}
        </div>
        {submitted && more.length > 0 && <Permissions list={more} more />}
        {!against && (
          <>
            <Label>权限</Label>
            <Permissions list={permissionsOf(manifest)} />
          </>
        )}
        {owner && submitted && picks && <KeyPicker manifest={manifest} value={keys} set={choose} />}
        <Look data={data} manifest={manifest} strategy={strategy}>
          <div className="mx-3 pt-1">{pages && <Code files={files} before={before} />}</div>
        </Look>
        <Steps>
          {happened.map((h) => (
            <Step key={h.key} {...h.step} at={h.at} />
          ))}
        </Steps>
      </Thing>
      {mine && (
        <ActPlace>
          <div className="flex flex-col gap-2">
            {question.why && (
              // On a ground of its own: it lies over what is read.
              <div className="rounded-[1.375rem] bg-background">
                <Why>{question.why}</Why>
              </div>
            )}
            {/* On a ground of its own: it is glass, and code or a chart beneath would show through. */}
            <div className="rounded-full bg-background">
              <SlideToSign
                doing={question.ask ? label("confirmDialog", question.state) : undefined}
                done="已生效"
                tap={submitted ? "批准" : "回退"}
                disabled={!!stands}
                sign={() => change(submitted ? "approve" : "rollBack")}
              >
                {stands || (submitted ? "滑动批准" : `滑动回退到${numbered(v)}`)}
              </SlideToSign>
            </div>
          </div>
        </ActPlace>
      )}
    </>
  );
}
