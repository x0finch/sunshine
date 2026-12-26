import { applyLook, LOOKS, savedLook, type Look } from "@sunshine/kit/look";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { BellRing, ChevronRight, Info, KeyRound, LogOut, Palette, Users } from "lucide-react";
import { useState } from "react";
import { post, queries, useOwner } from "@/api";
import { About } from "@/parts/about";
import { Emblem, Item, Page, Pick, Row } from "@/parts/frame";
import { tryPush } from "@/parts/push";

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
  const [look, setLook] = useState<Look>(savedLook);
  const leave = async () => {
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
          <Row
            onClick={() => void tryPush()}
            face={<Emblem icon={BellRing} />}
            title="推送试验"
            under="发一条通知到这台手机"
          />
        </>
      )}
      <Row onClick={() => setAbout(true)} face={<Emblem icon={Info} />} title="关于" right={next} />
      <About open={about} onClose={() => setAbout(false)} />
    </Page>
  );
}
