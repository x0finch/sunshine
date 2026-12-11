import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { startFromTemplate } from "@/lib/server/template-fns";
import { TEMPLATES, formProblem, type TemplateForm } from "@/lib/template";
import type { useAction } from "@/lib/use-action";

const START: TemplateForm = {
  template: "sma_strike",
  id: "",
  subaccount: "",
  subaccountUid: "",
  settingsFile: "strategy.sma_strike.yaml",
  checkTime: "",
  riskFile: "risk.yaml",
  instruments: "BTC-USD-",
  maxSize: "1",
  priceBand: "0.05",
  maxOrdersPerDay: "4",
  maxOpenContracts: "1",
  maxNotional: "1",
};

/** A strategy from a template, as a dialog view; submitting it opens its review page. */
export function TemplateFormView(props: {
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
}) {
  const { action } = props;
  const navigate = useNavigate();
  const [form, setForm] = useState<TemplateForm>(START);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof TemplateForm) => (value: string) => setForm({ ...form, [key]: value });
  const submit = () => {
    setProblem(formProblem(form));
    if (formProblem(form) !== null) return;
    void action.run(
      "template",
      async () => {
        const { hash } = await startFromTemplate({ data: form });
        await navigate({ to: "/manifest/$hash", params: { hash } });
      },
      "sending",
    );
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogView
        title={`从模板新建 · ${TEMPLATES[form.template].title}`}
        error={problem ?? action.errorOf("template")}
        actions={
          <>
            <Button type="button" variant="ghost" disabled={action.busy} onClick={props.onCancel}>
              取消
            </Button>
            <StatefulButton
              type="submit"
              {...action.button("template")}
              disabled={action.busy || form.id === "" || form.subaccount === ""}
            >
              提交审核
            </StatefulButton>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
          <Field label="策略 ID" value={form.id} onChange={set("id")} placeholder="SmaStrike-002" />
          <Field label="子账户" value={form.subaccount} onChange={set("subaccount")} />
          <Field label="子账户 UID" value={form.subaccountUid} onChange={set("subaccountUid")} />
          <Field label="参数文件" value={form.settingsFile} onChange={set("settingsFile")} />
          <Field
            label="检查时间（UTC）"
            value={form.checkTime}
            onChange={set("checkTime")}
            placeholder="参数文件中的时间"
          />
          <Field label="风控文件" value={form.riskFile} onChange={set("riskFile")} />
          <Field label="合约前缀" value={form.instruments} onChange={set("instruments")} />
          <Field label="单笔张数上限" value={form.maxSize} onChange={set("maxSize")} />
          <Field label="价格偏离上限" value={form.priceBand} onChange={set("priceBand")} />
          <Field
            label="每日订单数"
            value={form.maxOrdersPerDay}
            onChange={set("maxOrdersPerDay")}
          />
          <Field
            label="持仓张数上限"
            value={form.maxOpenContracts}
            onChange={set("maxOpenContracts")}
          />
          <Field
            label="名义价值上限（BTC）"
            value={form.maxNotional}
            onChange={set("maxNotional")}
          />
        </div>
      </DialogView>
    </form>
  );
}
