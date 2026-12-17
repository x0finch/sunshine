// What the console's navigation tells the human on every page: how much waits on the
// approvals page, and the state the signer and the engine last published.
import { describe, expect, test } from "vite-plus/test";
import { ago } from "@/lib/ago";
import type { EnableRequest } from "@/lib/enable-row";
import { errorText } from "@/lib/error-text";
import { healthLines } from "@/lib/health";
import { waitingCount } from "@/lib/waiting";
import { AGENT, hashOf, remote } from "./helpers/agent-reads.ts";

const asked = (
  m: Record<string, any>,
  approvedManifest: string | null,
  latest = true,
): EnableRequest => ({
  strategy: m.id,
  manifest: hashOf(m),
  body: m,
  requestedBy: AGENT,
  agentName: "research-agent",
  requestedAt: "2026-12-11T09:00:00Z",
  approvedManifest,
  latest,
  version: latest ? 2 : 1,
  newest: { manifest: hashOf(m), version: 2 },
  live: false,
  rejected: false,
  state: null,
  running: false,
  name: m.title,
});

describe("the count beside 审批", () => {
  const first = remote();
  const next = remote({ title: "Second" });
  const later = remote({ title: "Third" });
  const order = { id: "a".repeat(64), body: {}, submittedAt: "" };

  test("counts every pending order and every version waiting to be enabled", () => {
    expect(waitingCount([order, order], [asked(first, null)])).toBe(3);
  });

  test("leaves out a version a later request of the same strategy has overtaken", () => {
    expect(waitingCount([], [asked(later, hashOf(first)), asked(next, hashOf(first), false)])).toBe(
      1,
    );
  });

  test("counts a version the page cannot read: the human has to look at it", () => {
    expect(waitingCount([], [{ ...asked(first, null), body: { nonsense: true } }])).toBe(1);
  });

  test("is zero when nothing waits", () => {
    expect(waitingCount([], [])).toBe(0);
  });
});

describe("the health line", () => {
  test("says what the signer last published; the engine keeps no state of its own", () => {
    expect(healthLines({ signer: { state: "normal" } })).toEqual([
      { name: "签名机", word: "正常", tone: "ok" },
    ]);
    expect(healthLines({ signer: { state: "tighten_only" } })).toEqual([
      { name: "签名机", word: "只减仓", tone: "warn" },
    ]);
    expect(healthLines({ signer: { state: "halted" } })).toEqual([
      { name: "签名机", word: "已停机", tone: "bad" },
    ]);
  });

  test("is left out until the signer has published anything", () => {
    expect(healthLines({ signer: null })).toEqual([]);
  });
});

describe("how long ago a row's thing happened", () => {
  const now = Date.parse("2026-12-11T10:00:00Z");
  test.each([
    ["2026-12-11T09:59:30Z", "刚刚"],
    ["2026-12-11T09:50:00Z", "10 分钟前"],
    ["2026-12-11T07:00:00Z", "3 小时前"],
    ["2026-12-09T10:00:00Z", "2 天前"],
    ["2026-10-01T10:00:00Z", "2026-10-01"],
    ["not a time", ""],
  ])("%s reads %s", (iso, words) => expect(ago(iso, now)).toBe(words));
});

describe("why an action failed, on the page", () => {
  test("shows the console's own reason, and never a browser's or a library's English", () => {
    expect(errorText(new Error("这张单已不在等待期内"))).toBe("这张单已不在等待期内");
    const dismissed = Object.assign(
      new Error("The operation either timed out or was not allowed."),
      {
        name: "NotAllowedError",
      },
    );
    expect(errorText(dismissed)).toBe("通行密钥验证已取消或超时");
    const logged: unknown[] = [];
    const log = console.error;
    console.error = (e: unknown) => logged.push(e);
    try {
      expect(errorText(new TypeError("Failed to fetch"))).toBe("操作失败");
    } finally {
      console.error = log;
    }
    expect(logged).toHaveLength(1);
    expect(errorText("anything else")).toBe("操作失败");
  });
});
