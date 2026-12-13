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
  title: TEMPLATES.sma_strike.title,
  description: TEMPLATES.sma_strike.description,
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
        title="从模板新建"
        error={problem ?? action.errorOf("template")}
        actions={
          <>
            <Button type="button" variant="ghost" disabled={action.busy} onClick={props.onCancel}>
              取消
            </Button>
            <StatefulButton
              type="submit"
              {...action.button("template")}
              disabled={action.busy || form.id === "" || form.title.trim() === ""}
            >
              提交审核
            </StatefulButton>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-y-4">
          <Field label="策略 ID" value={form.id} onChange={set("id")} placeholder="SmaStrike-002" />
          <Field label="标题" value={form.title} onChange={set("title")} />
          <Field label="说明" value={form.description} onChange={set("description")} />
        </div>
      </DialogView>
    </form>
  );
}
