import agent from "../../../contracts/machines/agent.json" with { type: "json" };
import app_start from "../../../contracts/machines/app_start.json" with { type: "json" };
import command from "../../../contracts/machines/command.json" with { type: "json" };
import confirm_dialog from "../../../contracts/machines/confirm_dialog.json" with { type: "json" };
import emergency_stop from "../../../contracts/machines/emergency_stop.json" with { type: "json" };
import engine_link from "../../../contracts/machines/engine_link.json" with { type: "json" };
import exchange_key from "../../../contracts/machines/exchange_key.json" with { type: "json" };
import fault_notice from "../../../contracts/machines/fault_notice.json" with { type: "json" };
import key_sheet from "../../../contracts/machines/key_sheet.json" with { type: "json" };
import key_use from "../../../contracts/machines/key_use.json" with { type: "json" };
import new_version from "../../../contracts/machines/new_version.json" with { type: "json" };
import notice from "../../../contracts/machines/notice.json" with { type: "json" };
import opens_switch from "../../../contracts/machines/opens_switch.json" with { type: "json" };
import order from "../../../contracts/machines/order.json" with { type: "json" };
import order_reminder from "../../../contracts/machines/order_reminder.json" with { type: "json" };
import package_version from "../../../contracts/machines/package_version.json" with { type: "json" };
import page_move from "../../../contracts/machines/page_move.json" with { type: "json" };
import page_task from "../../../contracts/machines/page_task.json" with { type: "json" };
import phone from "../../../contracts/machines/phone.json" with { type: "json" };
import push from "../../../contracts/machines/push.json" with { type: "json" };
import request from "../../../contracts/machines/request.json" with { type: "json" };
import sheet from "../../../contracts/machines/sheet.json" with { type: "json" };
import signing_page from "../../../contracts/machines/signing_page.json" with { type: "json" };
import strategy_falls from "../../../contracts/machines/strategy_falls.json" with { type: "json" };
import strategy_health from "../../../contracts/machines/strategy_health.json" with { type: "json" };
import strategy_run from "../../../contracts/machines/strategy_run.json" with { type: "json" };
import strategy_view from "../../../contracts/machines/strategy_view.json" with { type: "json" };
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
  app_start,
  command,
  confirm_dialog,
  emergency_stop,
  engine_link,
  exchange_key,
  fault_notice,
  key_sheet,
  key_use,
  new_version,
  notice,
  opens_switch,
  order,
  order_reminder,
  package_version,
  page_move,
  page_task,
  phone,
  push,
  request,
  sheet,
  signing_page,
  strategy_falls,
  strategy_health,
  strategy_run,
  strategy_view,
  upload,
  viewer,
} as Record<MachineName, Machine>;

export type MachineName =
  | "agent"
  | "app_start"
  | "command"
  | "confirm_dialog"
  | "emergency_stop"
  | "engine_link"
  | "exchange_key"
  | "fault_notice"
  | "key_sheet"
  | "key_use"
  | "new_version"
  | "notice"
  | "opens_switch"
  | "order"
  | "order_reminder"
  | "package_version"
  | "page_move"
  | "page_task"
  | "phone"
  | "push"
  | "request"
  | "sheet"
  | "signing_page"
  | "strategy_falls"
  | "strategy_health"
  | "strategy_run"
  | "strategy_view"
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
