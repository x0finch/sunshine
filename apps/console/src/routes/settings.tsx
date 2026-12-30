import { applyLook, LOOKS, savedLook, type Look } from "@sunshine/kit/look";
import { Switch } from "@/glass/controls/Switch";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  BellRing,
  ChevronRight,
  Info,
  KeyRound,
  LogOut,
  Palette,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useState } from "react";
import { post, queries, useOwner } from "@/api";
import { About } from "@/parts/about";
import { CheckSandbox } from "@/parts/check-sandbox";
import { Sheets } from "@/parts/sheet";
import { Pick } from "@/parts/controls";
import { Emblem, Item, Page, Row } from "@/parts/frame";
import { useColour } from "@/parts/glass";
import { takesPush, turnOff, usePush } from "@/parts/push";

export const Route = createFileRoute("/settings")({ component: Settings });

/** Keeps the line beneath a title while what it says is read, so the title does not move. */
const HELD = "\u00a0";
const next = <ChevronRight aria-hidden className="size-[1.125rem] text-faint" />;

function Settings() {
  const owner = useOwner();
  const keys = useQuery({ ...queries.keys, enabled: owner }).data?.keys;
  const people = useQuery({ ...queries.people, enabled: owner }).data;
  const client = useQueryClient();
  const go = useNavigate();
  const [about, setAbout] = useState(false);
  const [checks, setChecks] = useState(false);
  const [look, setLook] = useState<Look>(savedLook);
  const push = usePush(owner);
  const colour = useColour("primary");
  const leave = async () => {
    // Offline or not, one gets out.
    if (owner) await turnOff().catch(() => {});
    await post("/api/session/end");
    client.clear();
    await go({ to: "/login" });
  };
  const there = (list: { state: string }[] = []) => list.filter((x) => x.state === "active").length;
  const dead = keys?.filter((k) => k.state === "dead").length ?? 0;
  return (
    <Page
      title="设置"
      more={
        <Item icon={LogOut} danger onSelect={() => void leave()}>
          退出登录
        </Item>
      }
    >
      <Row
        face={<Emblem icon={Palette} />}
        title="外观"
        right={
          <Pick
            label="外观"
            value={look}
            items={LOOKS}
            set={(k) => {
              setLook(k);
              applyLook(k);
            }}
          />
        }
      />
      {owner && (
        <>
          <Row
            to="/people"
            face={<Emblem icon={Users} />}
            title="用户"
            under={
              people ? `${there(people.agents)} 个 Agent，${there(people.viewers)} 个只读` : HELD
            }
            right={next}
          />
          <Row
            to="/keys"
            face={<Emblem icon={KeyRound} />}
            title="密钥"
            under={
              !keys
                ? HELD
                : !keys.length
                  ? "还没有"
                  : dead
                    ? `${keys.length} 把，${dead} 把不能用`
                    : `${keys.length} 把`
            }
            right={next}
          />
          {takesPush() && (
            <Row
              face={<Emblem icon={BellRing} />}
              title="推送到这台设备"
              under={
                push.on === undefined ? HELD : push.on ? "和 Telegram 一起发" : "现在只发 Telegram"
              }
              right={
                push.on !== undefined && (
                  // The row has its name already: the switch's own is for who cannot see it.
                  <span className="[&_label]:sr-only">
                    <Switch
                      label="推送到这台设备"
                      color={colour}
                      checked={push.on}
                      disabled={push.busy}
                      onChange={(on) => void push.set(on)}
                    />
                  </span>
                )
              }
            />
          )}
        </>
      )}
      {owner && (
        <Row
          onClick={() => setChecks(true)}
          face={<Emblem icon={ShieldCheck} />}
          title="检查策略网页的沙盒"
          under="每台新手机试一次"
          right={next}
        />
      )}
      <Row onClick={() => setAbout(true)} face={<Emblem icon={Info} />} title="关于" right={next} />
      <Sheets>{checks && <CheckSandbox onClose={() => setChecks(false)} />}</Sheets>
      <About open={about} onClose={() => setAbout(false)} />
    </Page>
  );
}
