import { useQuery } from "@tanstack/react-query";
import { Check, KeyRound, Server, Smartphone } from "lucide-react";
import { useState } from "react";
import { queries, useOwner } from "@/api";
import { useRunning } from "@/machine";
import { Secret } from "./copy";
import { Do, Sheet } from "./sheet";

/** The key is on its way from the phone to the engine until the engine knows it. */
const Art = ({ known }: { known: boolean }) => (
  <div
    role="img"
    aria-label={known ? "引擎已经认出你" : "引擎还没有认出你"}
    className="relative mx-auto flex w-64 items-center justify-between"
  >
    <span className="flex size-16 items-center justify-center rounded-full bg-secondary text-title">
      <Smartphone className="size-7" strokeWidth={1.6} />
    </span>
    <i className="absolute inset-x-19 border-t-2 border-dotted border-faint" />
    {!known && (
      <span className="gives-key absolute left-16 flex size-9 items-center justify-center rounded-full bg-primary text-primary-foreground">
        <KeyRound className="size-[1.0625rem]" />
      </span>
    )}
    <span className="relative flex size-16 items-center justify-center rounded-full bg-secondary text-title">
      <Server className="size-7" strokeWidth={1.6} />
      {known && (
        <span className="has-key absolute -right-0.5 -bottom-0.5 flex size-6 items-center justify-center rounded-full bg-success text-background">
          <Check className="size-3.5" strokeWidth={3} />
        </span>
      )}
    </span>
  </div>
);

/** How the engine comes to know the owner. He carries his public key there himself: an engine that
 * took it from here would take anybody's from whoever holds this server. */
export function ConnectEngine(p: { open: boolean; onClose: () => void; first?: boolean }) {
  const { data: people } = useQuery({ ...queries.people, enabled: useOwner() && p.open });
  const board = useQuery(queries.board);
  const known = board.data?.knows_owner === true && board.data.link.state === "online";
  const [task, at] = useRunning("page_task");
  const [found, setFound] = useState("");
  const test = async () => {
    task.send("START");
    const { data, error } = await board.refetch();
    if (!data || error) setFound("连不上服务，再试一次");
    else if (data.link.state !== "online") setFound("引擎没连上，再试一次");
    else setFound(data.knows_owner ? "引擎已经认出你" : "引擎还没认出你，再试一次");
    task.send("DONE");
  };
  const said = { idle: "测试连接", running: "正在测试" }[at] ?? found;
  const keys = people?.owner.keys.map((k) => ({ credential_id: k.id, spki: k.spki }));
  return (
    <Sheet
      open={p.open}
      onClose={() => {
        task.send("RESET");
        p.onClose();
      }}
      art={<Art known={known} />}
      title="让引擎认出你"
      foot={
        <>
          {!(p.first && known) && (
            <Do onClick={() => void test()}>
              <span aria-live="polite">{said}</span>
            </Do>
          )}
          {p.first && (
            <Do second={!known} onClick={p.onClose}>
              进入
            </Do>
          )}
        </>
      }
    >
      <p className="pb-3 leading-6 text-muted-foreground">
        引擎靠公钥认出你的签名。
        <br />
        把下面两项填进引擎配置，再重新部署。
      </p>
      <Secret name="名称" value="OWNER_KEYS" />
      <Secret long name="值" value={keys ? JSON.stringify(keys) : ""} />
    </Sheet>
  );
}

/** Set by the setup, so that the first page he sees opens with it. */
export const afterSetup = { yes: false };
