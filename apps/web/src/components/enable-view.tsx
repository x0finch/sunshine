import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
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
import { DialogView } from "@/components/dialog";
import { Row, Rows } from "@/components/rows";
import { Subaccount } from "@/components/subaccount";
import { ENV_LABEL, ENVS, type Env } from "@/lib/env";
import { enableChoice, keyName, readKeysFor, type LibraryKey } from "@/lib/library";
import type { Manifest } from "@/lib/manifest";
import type { EnableKeys } from "@/lib/registration";
import type { useAction } from "@/lib/use-action";

function KeySelect(props: {
  keys: LibraryKey[];
  value: string | null;
  onChange: (keyId: string) => void;
  missing: string;
}) {
  if (props.keys.length === 0) return <span className="text-neg">{props.missing}</span>;
  return (
    <Select value={props.value ?? undefined} onValueChange={props.onChange}>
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
  );
}

/**
 * Putting a version live: the human picks the environment and the strategy's two library keys,
 * a trade key and a read-only key of one subaccount, and signs. The holders check both again.
 */
export function EnableView(props: {
  manifest: Manifest;
  /** The key library; null when it could not be read. */
  library: LibraryKey[] | null;
  /** The key library page's sub-account names. */
  names: Record<string, string>;
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
  onEnable: (env: Env, keys: EnableKeys) => Promise<void> | void;
}) {
  const { manifest, action } = props;
  const [env, setEnv] = useState<Env>("demo");
  const [tradeId, setTradeId] = useState<string | null>(null);
  const [readId, setReadId] = useState<string | null>(null);
  const choice = props.library === null ? null : enableChoice(manifest.id, env, props.library);
  const trade = choice?.trade.find((k) => k.keyId === tradeId) ?? choice?.trade[0] ?? null;
  const reads = choice === null ? [] : readKeysFor(trade, choice);
  const read = reads.find((k) => k.keyId === readId) ?? reads[0] ?? null;
  const ready = trade !== null && read !== null;
  return (
    <DialogView
      title={`启用 ${manifest.id}`}
      error={action.errorOf("sign")}
      actions={
        <>
          <Button variant="ghost" disabled={action.busy} onClick={props.onCancel}>
            取消
          </Button>
          <StatefulButton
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
            {env === "live" ? "用通行密钥启用实盘" : "用通行密钥启用"}
          </StatefulButton>
        </>
      }
    >
      <Tabs
        value={env}
        onValueChange={(v) => {
          setEnv(v as Env);
          setTradeId(null);
          setReadId(null);
        }}
      >
        <TabsList aria-label="盘别" className="grid w-full grid-cols-2">
          {ENVS.map((e) => (
            <TabsTrigger key={e} value={e} className="w-full">
              {ENV_LABEL[e]}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {choice === null ? (
        <p className="text-sm text-neg">无法读取密钥库</p>
      ) : (
        <Rows narrow>
          <Row label="交易密钥">
            <KeySelect
              keys={choice.trade}
              value={trade?.keyId ?? null}
              onChange={(id) => {
                setTradeId(id);
                setReadId(null);
              }}
              missing="没有可用的交易密钥"
            />
          </Row>
          <Row label="只读密钥">
            <KeySelect
              keys={reads}
              value={read?.keyId ?? null}
              onChange={setReadId}
              missing="该子账户没有可用的只读密钥"
            />
          </Row>
          {trade !== null && trade.uid !== null && (
            <Row label="子账户">
              <Subaccount uid={trade.uid} names={props.names} />
            </Row>
          )}
        </Rows>
      )}
    </DialogView>
  );
}
