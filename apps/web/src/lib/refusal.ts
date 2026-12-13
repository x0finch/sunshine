// The signer writes why it refused an order in English (its receipts are a contract shared with
// the engine). The console shows it in Chinese: the known reasons by pattern, any other as a
// plain "签名机拒绝" with the signer's own words kept for a tooltip.

const PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^expired$/, () => "已过期"],
  [/tighten-only/, () => "签名机只减仓中"],
  [/^the signer is halted/, () => "签名机已停止"],
  [/^no trade key for /, () => "还没有交易密钥"],
  [/^a close must reduce a position/, () => "不是减仓"],
  [/would pass the .* the venue holds in/, () => "平仓数量超过持仓"],
  [/^the venue did not say its position in (\S+)$/, (m) => `交易所未返回 ${m[1]} 的持仓`],
];

/** A refusal reason in Chinese, and the signer's words when they were not recognised. */
export function refusalText(detail: string | null | undefined): {
  text: string;
  original?: string;
} {
  if (detail === null || detail === undefined || detail === "") return { text: "—" };
  for (const [re, say] of PATTERNS) {
    const m = detail.match(re);
    if (m !== null) return { text: say(m) };
  }
  return { text: "签名机拒绝", original: detail };
}
