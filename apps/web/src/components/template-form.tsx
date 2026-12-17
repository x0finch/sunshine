import { Button, StatefulButton } from "@sunshine/ui/components/motion/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@sunshine/ui/components/motion/select";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { CodeHosts } from "@/components/code-hosts";
import { DialogView } from "@/components/dialog";
import { Field } from "@/components/field";
import { Line } from "@/components/strategy-report";
import { startFromTemplate } from "@/lib/server/template-fns";
import {
  TEMPLATES,
  exampleId,
  formProblem,
  templateFacts,
  templateKind,
  type TemplateForm,
} from "@/lib/template";
import type { useAction } from "@/lib/use-action";

const START: TemplateForm = { template: "", id: "", title: "", description: "" };

/** A strategy or a data source from a template, as a dialog view; submitting it opens its review page. */
export function TemplateFormView(props: {
  action: ReturnType<typeof useAction>;
  onCancel: () => void;
}) {
  const { action } = props;
  const navigate = useNavigate();
  const [form, setForm] = useState<TemplateForm>(START);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof TemplateForm) => (value: string) => setForm({ ...form, [key]: value });
  const picked = TEMPLATES[form.template];
  // The title and description follow the template; the human edits them after choosing it.
  const pick = (template: string) => {
    const t = TEMPLATES[template];
    if (t !== undefined) setForm({ ...form, template, title: t.title, description: t.description });
  };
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
              disabled={
                action.busy || picked === undefined || form.id === "" || form.title.trim() === ""
              }
            >
              提交审核
            </StatefulButton>
          </>
        }
      >
        <div className="grid grid-cols-1 gap-y-4">
          {/* beUI's trigger takes no aria-label, so the group carries the name. */}
          {/* The list opens inside the dialog: before a template is picked the dialog is only
              as tall as this, so room is kept for the list. */}
          <div
            role="group"
            aria-label="模板"
            className={picked === undefined ? "min-h-48" : undefined}
          >
            <Select value={form.template} onValueChange={pick}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="选择模板" />
              </SelectTrigger>
              <SelectContent>
                {Object.values(TEMPLATES).map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {picked !== undefined && (
            <>
              <Field
                label={`${templateKind(picked)} ID`}
                value={form.id}
                onChange={set("id")}
                placeholder={exampleId(picked.id)}
              />
              <Field label="标题" value={form.title} onChange={set("title")} />
              <Field label="说明" value={form.description} onChange={set("description")} />
              {templateFacts(picked).length > 0 && (
                <dl className="flex flex-col gap-2">
                  {templateFacts(picked).map((f) => (
                    <Line key={f.label} label={f.label}>
                      {f.value}
                    </Line>
                  ))}
                </dl>
              )}
              <CodeHosts
                hosts={(picked.hosts ?? []).map((name) => ({ name, added: false }))}
                holdsKey={picked.type !== "source" || picked.read_key === true}
              />
            </>
          )}
        </div>
      </DialogView>
    </form>
  );
}
