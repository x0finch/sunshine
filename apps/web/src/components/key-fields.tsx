import { Input } from "@sunshine/ui/components/motion/input";
import type { ApiKey } from "@/lib/key-intake";

export const EMPTY: ApiKey = { apiKey: "", secret: "", passphrase: "" };

export function KeyFields(props: {
  title: string;
  hint: string;
  /** False where the page already names the key above the fields. */
  legend?: boolean;
  value: ApiKey;
  onChange: (v: ApiKey) => void;
}) {
  const { title, hint, value, onChange } = props;
  return (
    <fieldset className="flex flex-col gap-4" aria-label={title}>
      {props.legend !== false && <legend className="mb-1 text-sm font-medium">{title}</legend>}
      <p className="text-sm text-muted-foreground">{hint}</p>
      <Input
        label={`${title} API key`}
        value={value.apiKey}
        onChange={(apiKey) => onChange({ ...value, apiKey })}
        autoComplete="off"
      />
      <Input
        label={`${title} secret`}
        type="password"
        value={value.secret}
        onChange={(secret) => onChange({ ...value, secret })}
        autoComplete="off"
      />
      <Input
        label={`${title} passphrase`}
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
