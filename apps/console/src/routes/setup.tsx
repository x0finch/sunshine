import { Input } from "@sunshine/kit/input";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Door, register } from "@/parts/door";

export const Route = createFileRoute("/setup")({ component: Setup });

function Setup() {
  const [code, setCode] = useState("");
  return (
    <Door
      title="第一次设置"
      text="输入部署时你自己生成的设置码，然后创建通行密钥。这个通行密钥就是主人，以后批准、签名和发指令都靠它。"
      button="创建主人的通行密钥"
      go={() => register("setup")({ code: code.trim() })}
    >
      <Input
        id="code"
        type="password"
        autoComplete="off"
        aria-label="设置码"
        placeholder="设置码"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
    </Door>
  );
}
