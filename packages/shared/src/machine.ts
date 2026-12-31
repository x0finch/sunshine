import agent from "../../../contracts/machines/agent.json" with { type: "json" };
import appStart from "../../../contracts/machines/appStart.json" with { type: "json" };
import command from "../../../contracts/machines/command.json" with { type: "json" };
import confirmDialog from "../../../contracts/machines/confirmDialog.json" with { type: "json" };
import emergencyStop from "../../../contracts/machines/emergencyStop.json" with { type: "json" };
import engineLine from "../../../contracts/machines/engineLine.json" with { type: "json" };
import enginePass from "../../../contracts/machines/enginePass.json" with { type: "json" };
import engineLink from "../../../contracts/machines/engineLink.json" with { type: "json" };
import exchangeKey from "../../../contracts/machines/exchangeKey.json" with { type: "json" };
import faultNotice from "../../../contracts/machines/faultNotice.json" with { type: "json" };
import keySheet from "../../../contracts/machines/keySheet.json" with { type: "json" };
import line from "../../../contracts/machines/line.json" with { type: "json" };
import keyUse from "../../../contracts/machines/keyUse.json" with { type: "json" };
import newerDraft from "../../../contracts/machines/newerDraft.json" with { type: "json" };
import newVersion from "../../../contracts/machines/newVersion.json" with { type: "json" };
import notice from "../../../contracts/machines/notice.json" with { type: "json" };
import opensSwitch from "../../../contracts/machines/opensSwitch.json" with { type: "json" };
import order from "../../../contracts/machines/order.json" with { type: "json" };
import orderReminder from "../../../contracts/machines/orderReminder.json" with { type: "json" };
import packageVersion from "../../../contracts/machines/packageVersion.json" with { type: "json" };
import pageMove from "../../../contracts/machines/pageMove.json" with { type: "json" };
import pageTask from "../../../contracts/machines/pageTask.json" with { type: "json" };
import phone from "../../../contracts/machines/phone.json" with { type: "json" };
import push from "../../../contracts/machines/push.json" with { type: "json" };
import request from "../../../contracts/machines/request.json" with { type: "json" };
import sheet from "../../../contracts/machines/sheet.json" with { type: "json" };
import sheetPages from "../../../contracts/machines/sheetPages.json" with { type: "json" };
import signingPage from "../../../contracts/machines/signingPage.json" with { type: "json" };
import strategyFalls from "../../../contracts/machines/strategyFalls.json" with { type: "json" };
import strategyHealth from "../../../contracts/machines/strategyHealth.json" with { type: "json" };
import strategyRun from "../../../contracts/machines/strategyRun.json" with { type: "json" };
import strategyView from "../../../contracts/machines/strategyView.json" with { type: "json" };
import upload from "../../../contracts/machines/upload.json" with { type: "json" };
import viewer from "../../../contracts/machines/viewer.json" with { type: "json" };

export interface Machine {
  owner: string;
  initial: string;
  states: Record<string, { label: string; meaning: string; final?: boolean }>;
  events: Record<string, string>;
  transitions: { from: string[]; on: string; when?: string; to?: string; do?: string[] }[];
}

export const MACHINES = {
  agent,
  appStart,
  command,
  confirmDialog,
  emergencyStop,
  engineLine,
  enginePass,
  engineLink,
  exchangeKey,
  faultNotice,
  keySheet,
  keyUse,
  line,
  newerDraft,
  newVersion,
  notice,
  opensSwitch,
  order,
  orderReminder,
  packageVersion,
  pageMove,
  pageTask,
  phone,
  push,
  request,
  sheet,
  sheetPages,
  signingPage,
  strategyFalls,
  strategyHealth,
  strategyRun,
  strategyView,
  upload,
  viewer,
} as Record<MachineName, Machine>;

export type MachineName =
  | "agent"
  | "appStart"
  | "command"
  | "confirmDialog"
  | "emergencyStop"
  | "engineLine"
  | "enginePass"
  | "engineLink"
  | "exchangeKey"
  | "faultNotice"
  | "keySheet"
  | "keyUse"
  | "line"
  | "newerDraft"
  | "newVersion"
  | "notice"
  | "opensSwitch"
  | "order"
  | "orderReminder"
  | "packageVersion"
  | "pageMove"
  | "pageTask"
  | "phone"
  | "push"
  | "request"
  | "sheet"
  | "sheetPages"
  | "signingPage"
  | "strategyFalls"
  | "strategyHealth"
  | "strategyRun"
  | "strategyView"
  | "upload"
  | "viewer";

export const initial = (machine: MachineName): string => MACHINES[machine].initial;

/** The word a human reads for a state. */
export const label = (machine: MachineName, state: string): string =>
  MACHINES[machine].states[state]?.label ?? state;

/** Where an event leads, and the effects to run once that is stored; null when it changes nothing. */
export function step(
  machine: MachineName,
  state: string,
  event: string,
  guards: Record<string, boolean> = {},
): { state: string; effects: string[] } | null {
  const m = MACHINES[machine];
  if (!(event in m.events)) throw new Error(`${machine} has no event ${event}`);
  const t = m.transitions.find(
    (x) => x.on === event && x.from.includes(state) && (x.when === undefined || guards[x.when]),
  );
  return t === undefined ? null : { state: t.to ?? state, effects: t.do ?? [] };
}
