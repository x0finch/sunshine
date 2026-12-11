// The signer writes why it refused an order in English (its receipts are a contract shared with
// the engine). The console shows it in Chinese: the known reasons by pattern, any other as a
// plain "签名机拒绝" with the signer's own words kept for a tooltip.

const PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [
    /^sell at (\S+) is too far below the mark (\S+)$/,
    (m) => `卖价 ${m[1]} 低于标记价 ${m[2]} 太多`,
  ],
  [/^buy at (\S+) is too far above the mark (\S+)$/, (m) => `买价 ${m[1]} 高于标记价 ${m[2]} 太多`],
  [/^size (\S+) exceeds (\S+)$/, (m) => `数量 ${m[1]} 超过上限 ${m[2]}`],
  [
    /^instrument (\S+) is not (allowed|in the strategy's limits)$/,
    (m) => `合约 ${m[1]} 不在允许范围`,
  ],
  [/^no mark price for (\S+)$/, (m) => `没有 ${m[1]} 的标记价`],
  [/^expired$/, () => "已过期"],
  [/tighten-only/, () => "签名机只减仓中"],
  [/^the signer is halted/, () => "签名机已停止"],
  [/^a close request is in effect/, () => "平仓中，不开新仓"],
  [/^no trade key for slot/, () => "还没有交易密钥"],
  [/^close size .* exceeds what is left to close/, () => "平仓数量超过剩余持仓"],
  [/would not reduce|does not reduce/, () => "不是减仓"],
  [/would pass the .* held in/, () => "平仓数量超过持仓"],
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
