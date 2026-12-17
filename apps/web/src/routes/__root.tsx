import { LocaleProvider, type LocaleMessages } from "@sunshine/ui/lib/i18n";
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";
import css from "../styles.css?url";

// The tokens in @sunshine/ui switch on a `dark` class. The console has no theme setting of its
// own: it follows the system, before the first paint and whenever the system changes.
const FOLLOW_SYSTEM_THEME = `(() => {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const apply = () => document.documentElement.classList.toggle("dark", dark.matches);
  apply();
  dark.addEventListener("change", apply);
})();`;

// beUI's own strings (status words, button names for screen readers), by component.
const BEUI_ZH: LocaleMessages = {
  codeBlock: { writing: "写入中", ready: "完整", copy: "复制代码", copied: "已复制" },
  fileDiff: {
    applying: "正在比较",
    applied: "差异完整",
    changes: "文件差异",
    copy: "复制差异",
    copied: "已复制",
  },
  CopyButton: { copy: "复制", copied: "已复制" },
  tabs: { scrollLeft: "向左滚动", scrollRight: "向右滚动" },
  checkbox: { checked: "已选", indeterminate: "部分选中" },
  drawer: { close: "关闭" },
  morphingModal: { close: "关闭" },
  animatedSidebar: { label: "主导航", toggle: "切换侧栏", close: "关闭侧栏" },
  notificationStack: {
    collapsedLabel: "通知",
    expandedLabel: "查看全部",
    emptyLabel: "暂无",
    collapsedAria: "通知：{count} 条，展开",
    expandedAria: "通知：{count} 条，{label}",
  },
  breadcrumb: { label: "位置", showHidden: "显示隐藏的路径" },
  loader: { label: "正在加载", scramble: "正在加载" },
  xyChart: {
    noData: "没有数据",
    missing: "没有数据",
    dataCaption: "{label}的数据",
    category: "时间",
    total: "合计",
    series: "数据",
    seriesValue: "{name} {value}",
    totalValue: "合计 {value}",
  },
  sparkline: {
    inspect: "{label}：查看各次读数",
    sample: "第 {index} 次",
    sampleValue: "{name}：{value}",
    range: "从 {first} 到 {last}",
    up: "升 {percent}%",
    down: "降 {percent}%",
  },
  lineChart: {
    label: "折线图",
    loading: "正在读取数据",
    loadingStatus: "读取中",
    inspect: "{label}：查看各次读数",
  },
  donutChart: { label: "占比图", total: "合计" },
};

// No title of its own: each page's comes from `lib/titles.ts`, also while its data is on the way
// (`components/route-states.tsx`), and a second title element would hide that one.
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "color-scheme", content: "light dark" },
    ],
    scripts: [{ children: FOLLOW_SYSTEM_THEME }],
    links: [{ rel: "stylesheet", href: css }],
  }),
  component: Root,
  shellComponent: Document,
});

function Root() {
  // The page shell that shows while the server wakes (public/sw.js). Not in development, where
  // the dev server answers at once.
  useEffect(() => {
    if (import.meta.env.PROD && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);
  return (
    <LocaleProvider locale="zh-CN" messages={BEUI_ZH}>
      <Outlet />
    </LocaleProvider>
  );
}

function Document({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="bg-background font-sans text-foreground antialiased">
        {children}
        <Scripts />
      </body>
    </html>
  );
}
