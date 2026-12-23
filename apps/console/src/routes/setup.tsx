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
      button="创建管理员的通行密钥"
      to="/connect"
      go={() => register("setup")({ code: code.trim() })}
    >
      <Input
        id="code"
        type="password"
        autoComplete="off"
        aria-label="设置码"
        placeholder="部署时填的设置码"
        value={code}
        onChange={(e) => setCode(e.target.value)}
      />
    </Door>
  );
}
