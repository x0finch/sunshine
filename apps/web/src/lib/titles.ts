// Each page's browser-tab title, by path. The route's `head` and the placeholder a page shows
// before its data arrives both read it, so the title changes the moment the address does.
const PAGES: [RegExp, string][] = [
  [/^\/$/, "运行"],
  [/^\/run\/[^/]+\/orders$/, "订单和回执"],
  [/^\/run\/[^/]+\/limits$/, "参数"],
  [/^\/run\//, "策略运行"],
  [/^\/approvals\/?$/, "审批"],
  [/^\/approve\//, "审批订单"],
  [/^\/manifest\//, "审核策略"],
  [/^\/strategies\/?$/, "策略"],
  [/^\/keys(\/|$)/, "密钥"],
  [/^\/agents\/?$/, "Agents"],
  [/^\/passkey\/?$/, "通行密钥"],
  [/^\/me\/?$/, "我"],
  [/^\/login\/?$/, "登录"],
];

export function titleOf(pathname: string): string {
  const name = PAGES.find(([path]) => path.test(pathname))?.[1];
  return name === undefined ? "Sunshine" : `${name} · Sunshine`;
}

/** A route's `head`: its title, from its path. */
export const head = ({ match }: { match: { pathname: string } }) => ({
  meta: [{ title: titleOf(match.pathname) }],
});
