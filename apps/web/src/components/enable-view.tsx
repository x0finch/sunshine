import { StatefulButton } from "@sunshine/ui/components/motion/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@sunshine/ui/components/motion/select";
import { Tabs, TabsList, TabsTrigger } from "@sunshine/ui/components/motion/tabs";
import { Fingerprint } from "@sunshine/ui/icons";
import { useState } from "react";
import { Actions, Crumbs } from "@/components/approval-parts";
import { CodeHosts } from "@/components/code-hosts";
import { ENV_LABEL, ENVS, type Env } from "@/lib/env";
import {
  enableChoice,
  keyName,
  readKeysFor,
  subaccountTitle,
  type LibraryKey,
} from "@/lib/library";
import type { EnableKeys } from "@/lib/registration";
import type { useAction } from "@/lib/use-action";

function KeySelect(props: {
  label: string;
  keys: LibraryKey[];
  value: string | null;
  onChange: (keyId: string) => void;
  missing: string;
}) {
  if (props.keys.length === 0) return <span className="text-neg">{props.missing}</span>;
  return (
    // beUI's trigger takes no aria-label, so the group carries the name.
    <div role="group" aria-label={props.label}>
      {/* Always controlled: a key no longer offered shows as unchosen, not as the last one. */}
      <Select value={props.value ?? ""} onValueChange={props.onChange}>
        <SelectTrigger className="w-full">
          <SelectValue placeholder="选择密钥" />
        </SelectTrigger>
        <SelectContent>
          {props.keys.map((k) => (
            <SelectItem key={k.keyId} value={k.keyId}>
              {keyName(k)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The key chosen, or the first one offered while none is; null when the chosen one is gone. */
function picked(keys: LibraryKey[], id: string | null): LibraryKey | null {
  return id === null ? (keys[0] ?? null) : (keys.find((k) => k.keyId === id) ?? null);
}

/**
 * Putting a version live, on a page of its own: the human picks where it runs and the
 * strategy's two library keys, a trade key and a read-only key of one subaccount, and signs.
 * The holders check both again.
 */
export function EnablePage(props: {
  /** The strategy's id, which the library binds keys to. */
  strategy: string;
  name: string;
  hash: string;
  version: number | null;
  /** The key library; null when it could not be read. */
  library: LibraryKey[] | null;
  /** The key library page's sub-account names. */
  names: Record<string, string>;
  holdSecs: number;
  /** The hosts the code may send data to besides the venue; `added` since the approved version. */
  hosts: { name: string; added: boolean }[];
  /** Why it may not be enabled; the passkey is offered only when there is none. */
  blocked: string[];
  action: ReturnType<typeof useAction>;
  onEnable: (env: Env, keys: EnableKeys) => Promise<void> | void;
  /** The environment to start on; demo unless a preview says otherwise. */
  initialEnv?: Env;
}) {
  const { action } = props;
  const [env, setEnv] = useState<Env>(props.initialEnv ?? "demo");
  const [tradeId, setTradeId] = useState<string | null>(null);
  const [readId, setReadId] = useState<string | null>(null);
  const choice = props.library === null ? null : enableChoice(props.strategy, env, props.library);
  const trade = choice === null ? null : picked(choice.trade, tradeId);
  const reads = choice === null ? [] : readKeysFor(trade, choice);
  const read = picked(reads, readId);
  // A key the human chose that the library no longer offers (removed or refused since) is never
  // swapped for another behind their back: they choose again.
  const gone = (tradeId !== null && trade === null) || (readId !== null && read === null);
  const ready = trade !== null && read !== null && !gone && props.blocked.length === 0;
  const label = props.version === null ? props.name : `${props.name} v${props.version}`;
  return (
    <div className="flex flex-col gap-8">
      <Crumbs
        items={[
          { label: "审批", to: "/approvals", search: { tab: "strategies" } },
          { label, to: "/manifest/$hash", params: { hash: props.hash } },
          { label: "启用" },
        ]}
      />
      <h1 className="text-lg font-semibold">{`启用 ${label}`}</h1>
      <section className="flex flex-col gap-3">
        <h2 className="text-sm text-muted-foreground">在哪里运行</h2>
        <Tabs
          value={env}
          onValueChange={(v) => {
            setEnv(v as Env);
            setTradeId(null);
            setReadId(null);
          }}
        >
          <TabsList aria-label="在哪里运行" className="grid w-full grid-cols-2">
            {ENVS.map((e) => (
              <TabsTrigger key={e} value={e} className="w-full">
                {ENV_LABEL[e]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-sm text-muted-foreground">
          {trade?.uid == null
            ? "密钥"
            : `密钥，都来自子账户 ${subaccountTitle(trade.uid, props.names)}`}
        </h2>
        {choice === null ? (
          <p className="text-sm text-neg">无法读取密钥库</p>
        ) : (
          <dl className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-3 text-sm">
            <dt className="text-muted-foreground">交易密钥</dt>
            <dd>
              <KeySelect
                label="交易密钥"
                keys={choice.trade}
                value={trade?.keyId ?? null}
                onChange={(id) => {
                  setTradeId(id);
                  setReadId(null);
                }}
                missing="没有可用的交易密钥"
              />
            </dd>
            <dt className="text-muted-foreground">只读密钥</dt>
            <dd>
              <KeySelect
                label="只读密钥"
                keys={reads}
                value={read?.keyId ?? null}
                onChange={setReadId}
                missing={trade === null ? "先选择交易密钥" : "该子账户没有可用的只读密钥"}
              />
            </dd>
          </dl>
        )}
        {gone && <p className="text-sm text-neg">选择的密钥已不可用，请重新选择</p>}
      </section>
      <CodeHosts hosts={props.hosts} />
      <p className="text-sm text-muted-foreground">{`批准后签名机先等 ${props.holdSecs} 秒，这段时间可以在 Telegram 撤销。`}</p>
      <Actions>
        {props.blocked.length > 0 && (
          <ul className="flex flex-col gap-2 text-sm text-destructive">
            {props.blocked.map((b) => (
              <li key={b}>{b}</li>
            ))}
          </ul>
        )}
        <StatefulButton
          size="lg"
          className="w-full"
          {...action.button("sign")}
          disabled={!ready || action.busy}
          icon={<Fingerprint />}
          onClick={() => {
            if (trade !== null && read !== null)
              void props.onEnable(env, {
                trade: { keyId: trade.keyId, uid: trade.uid },
                read: { keyId: read.keyId, uid: read.uid },
              });
          }}
        >
          {`用通行密钥批准，${ENV_LABEL[env]}`}
        </StatefulButton>
        {action.errorOf("sign") && (
          <p className="text-sm text-destructive">{action.errorOf("sign")}</p>
        )}
      </Actions>
    </div>
  );
}
