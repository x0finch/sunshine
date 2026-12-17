// Why the signer refused an order, as a short word for a list: the known reasons by pattern, any
// other as a plain "签名机拒绝" with the signer's own sentence kept for a tooltip. The signer
// writes its reasons in Chinese; a receipt from before it did keeps its English sentence, so both
// are matched.

const PATTERNS: [RegExp, (m: RegExpMatchArray) => string][] = [
  [/^expired$/, () => "已过期"],
  [/tighten-only/, () => "签名机只减仓中"],
  [/^the signer is halted/, () => "签名机已停止"],
  [/^no trade key for /, () => "还没有交易密钥"],
  [/^a close must reduce a position/, () => "不是减仓"],
  [/would pass the .* the venue holds in/, () => "平仓数量超过持仓"],
  [/^the venue did not say its position in (\S+)$/, (m) => `交易所未返回 ${m[1]} 的持仓`],
  [/^已过期$/, () => "已过期"],
  [/只减仓中/, () => "签名机只减仓中"],
  [/^签名机已停止/, () => "签名机已停止"],
  [/还没有交易密钥$/, () => "还没有交易密钥"],
  [/^平仓单必须减仓/, () => "不是减仓"],
  [/^平仓单合计 .*超过交易所的/, () => "平仓数量超过持仓"],
  [/^交易所未返回 (\S+) 的持仓$/, (m) => `交易所未返回 ${m[1]} 的持仓`],
];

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
