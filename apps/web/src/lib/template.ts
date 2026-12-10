// A strategy a human starts from one of the release's templates (contracts/templates): the
// same code bundle, settings and manifest an agent would submit, built from the console's
// form. The manifest's limits bind only within the risk file's caps, and only once a human
// has approved the manifest with a passkey on its review page.
import sma from "../../../../contracts/templates/sma_strike.json";
import { itemHash } from "./item-hash";
import type { Json } from "./json";

export interface Template {
  id: string;
  entry: string;
  files: Record<string, string>;
  settings: string[];
  hosts: string[];
}

export const TEMPLATES: Record<string, { title: string; template: Template }> = {
  sma_strike: { title: "卖出期权 · 30 日均线行权价", template: sma },
};

export interface TemplateForm {
  template: string;
  id: string;
  subaccount: string;
  /** The venue's uid of the subaccount, as OKX shows it. */
  subaccountUid: string;
  settingsFile: string;
  /** HH:MM in UTC; empty keeps the settings file's. */
  checkTime: string;
  riskFile: string;
  instruments: string;
  maxSize: string;
  priceBand: string;
  maxOrdersPerDay: string;
  maxOpenContracts: string;
  maxNotional: string;
}

export interface Submission {
  bundle: { [key: string]: Json };
  settings: { [key: string]: Json };
  manifest: { [key: string]: Json };
}

const STRATEGY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** Why the form cannot be submitted, in the console's words; null when it can. */
export function formProblem(form: TemplateForm): string | null {
  if (!(form.template in TEMPLATES)) return "没有这个模板";
  if (!STRATEGY.test(form.id)) return "策略 ID 只能用字母、数字和连字符";
  if (form.subaccount.trim() === "") return "请填写子账户";
  if (!/^[0-9]{1,32}$/.test(form.subaccountUid.trim())) return "子账户 UID 只能是数字";
  if (form.checkTime !== "" && !TIME.test(form.checkTime)) return "检查时间格式为 HH:MM";
  for (const value of [form.maxSize, form.priceBand, form.maxOpenContracts, form.maxNotional]) {
    if (!DECIMAL.test(value)) return "限额必须是数字";
  }
  if (!/^[1-9][0-9]*$/.test(form.maxOrdersPerDay)) return "每日订单数必须是正整数";
  if (form.instruments.trim() === "") return "请填写合约前缀";
  return null;
}

export async function fromTemplate(form: TemplateForm, riskHash: string): Promise<Submission> {
  const problem = formProblem(form);
  if (problem !== null) throw new Error(problem);
  const { title, template } = TEMPLATES[form.template];
  const bundle = { version: 1, type: "code_bundle", files: template.files };
  const settings: { [key: string]: Json } = { settings_file: form.settingsFile };
  if (form.checkTime !== "") settings.check_time_utc = form.checkTime;
  const manifest = {
    version: 1,
    type: "strategy_manifest",
    id: form.id,
    title,
    description: `模板 ${template.id}`,
    mode: "hosted",
    subaccount: form.subaccount.trim(),
    subaccount_uid: form.subaccountUid.trim(),
    risk: { name: form.riskFile, hash: riskHash },
    keys: [
      { slot: "main-trade", venue: "okx", permission: "trade" },
      { slot: "main-read", venue: "okx", permission: "read" },
    ],
    limits: {
      instruments: form.instruments
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
      max_size: form.maxSize,
      price_band: form.priceBand,
      max_orders_per_day: Number(form.maxOrdersPerDay),
      max_open_contracts: form.maxOpenContracts,
      max_notional: form.maxNotional,
    },
    hosts: template.hosts,
    previous: null,
    code: { hash: await itemHash(bundle), entry: template.entry },
    settings_hash: await itemHash(settings),
  };
  return { bundle, settings, manifest };
}

/** The submitter recorded for a human: never an agent's `agt_` id. */
export const humanSubmitter = (userId: string) => {
  if (!/^[A-Za-z0-9_-]{1,57}$/.test(userId)) throw new Error("无法识别当前用户");
  return `human:${userId}`;
};
