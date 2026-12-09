import { Field } from "@/components/field";
import type { ApiKey } from "@/lib/key-intake";

export const EMPTY: ApiKey = { apiKey: "", secret: "", passphrase: "" };

/** The three parts of one exchange key; `title` names the key in each field's label. */
export function KeyFields(props: { title: string; value: ApiKey; onChange: (v: ApiKey) => void }) {
  const { title, value, onChange } = props;
  return (
    <fieldset className="flex flex-col gap-4" aria-label={title}>
      <Field
        label={`${title} · API Key`}
        value={value.apiKey}
        onChange={(apiKey) => onChange({ ...value, apiKey })}
        autoComplete="off"
      />
      <Field
        label={`${title} · Secret Key`}
        type="password"
        value={value.secret}
        onChange={(secret) => onChange({ ...value, secret })}
        autoComplete="off"
      />
      <Field
        label={`${title} · Passphrase（口令）`}
        type="password"
        value={value.passphrase}
        onChange={(passphrase) => onChange({ ...value, passphrase })}
        autoComplete="off"
      />
    </fieldset>
  );
}

export function complete(k: ApiKey): boolean {
  return k.apiKey !== "" && k.secret !== "" && k.passphrase !== "";
}
