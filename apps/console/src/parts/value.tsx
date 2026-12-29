// One value of a strategy, chosen: a parameter, or what a button takes.
import { RangeSlider } from "@/glass/controls/RangeSlider";
import { Input, Pick } from "@/parts/controls";
import { useColour } from "@/parts/glass";
import type { Param } from "@sunshine/strategy/package";
import { useState, type ReactNode } from "react";

export type Value = string | number;

/** A range of few steps is a list as well; one of many is a slider. */
function steps({ min, max, step = 1 }: Param): number[] | null {
  if (min === undefined || max === undefined) return null;
  const n = Math.round((max - min) / step) + 1;
  const digits = String(step).split(".")[1]?.length ?? 0;
  return n > 100 ? null : Array.from({ length: n }, (_, i) => +(min + i * step).toFixed(digits));
}
const choicesOf = (p: Param): Value[] | null => p.options ?? steps(p);
const ranged = (p: Param) => p.min !== undefined && p.max !== undefined;

const Line = ({ label, children }: { label: ReactNode; children: ReactNode }) => (
  <div className="flex min-h-[3.25rem] items-center justify-between gap-4 py-1.5 pr-4 pl-5 text-[0.9375rem]">
    <span>{label}</span>
    {children}
  </div>
);
const Fixed = ({ p, value }: { p: Param; value: Value }) => (
  <span className="text-muted-foreground tabular-nums">
    {value}
    {p.unit}
  </span>
);

function Slide(o: { p: Param; value: number; moved: (v: number) => void; settled?: () => void }) {
  const { p, value } = o;
  const colour = useColour("primary");
  return (
    <span className="flex w-44 items-center gap-3">
      <span
        className="min-w-0 flex-1 *:gap-0! [&_label]:sr-only"
        onPointerUp={o.settled}
        onKeyUp={o.settled}
      >
        <RangeSlider
          label={p.label}
          showValue={false}
          size="sm"
          color={colour}
          value={value}
          min={p.min}
          max={p.max}
          step={p.step ?? 1}
          onChange={o.moved}
        />
      </span>
      <span className="w-12 shrink-0 text-right text-sm tabular-nums">
        {value}
        {p.unit}
      </span>
    </span>
  );
}

/** A parameter as it is, and what may be chosen instead: the platform asks once it is let go. */
export function SettingOf(o: {
  p: Param;
  was: Value;
  change: (v: Value) => void;
  readOnly: boolean;
  /** What it is still, where `was` is only chosen and not signed yet: both stand under its name. */
  still?: Value;
}) {
  const { p, was, change } = o;
  const named =
    o.still === undefined ? (
      p.label
    ) : (
      <span className="flex flex-col">
        {p.label}
        <span className="text-[0.8125rem] leading-5 text-new tabular-nums">
          {o.still}
          {p.unit} → {was}
          {p.unit}
        </span>
      </span>
    );
  const choices = choicesOf(p);
  const [held, setHeld] = useState<number | null>(null);
  const settle = () => {
    if (held !== null && held !== was) change(held);
    setHeld(null);
  };
  return (
    <Line label={named}>
      {o.readOnly || (!choices && !ranged(p)) ? (
        <Fixed p={p} value={was} />
      ) : choices ? (
        <Pick
          label={p.label}
          value={was}
          items={choices.map((v) => [v, `${v}${p.unit}`] as const)}
          set={change}
        />
      ) : (
        <Slide p={p} value={held ?? Number(was)} moved={setHeld} settled={settle} />
      )}
    </Line>
  );
}

/** The same in the platform's own question, where it is only signed at the end. */
export function Filled(o: {
  p: Param;
  /** What it is now, where it changes something. */
  was: Value | undefined;
  value: Value;
  set: (v: Value) => void;
  disabled: boolean;
}) {
  const { p, value, set } = o;
  const choices = choicesOf(p);
  // As it was typed: the number of "1." is 1, and its point would be gone before the 5 comes.
  const [typed, setTyped] = useState(String(value));
  const label = (
    <span className="flex flex-col">
      {p.label}
      {o.was !== undefined && (
        <span className="text-[0.8125rem] leading-5 text-muted-foreground tabular-nums">
          现在 {o.was}
          {p.unit}
        </span>
      )}
    </span>
  );
  if (o.disabled)
    return (
      <Line label={label}>
        <Fixed p={p} value={value} />
      </Line>
    );
  return (
    <Line label={label}>
      {choices ? (
        <Pick
          label={p.label}
          value={value}
          items={choices.map((v) => [v, `${v}${p.unit}`] as const)}
          set={set}
        />
      ) : ranged(p) ? (
        <Slide p={p} value={Number(value)} moved={set} />
      ) : (
        <span className="flex w-40 items-center gap-2">
          <Input
            aria-label={p.label}
            value={typed}
            inputMode={typeof p.default === "number" ? "decimal" : "text"}
            onValueChange={(said) => {
              setTyped(said);
              // What is no number stays as it was typed, and cannot be signed.
              const n = Number(said);
              set(typeof p.default === "number" && said.trim() && !Number.isNaN(n) ? n : said);
            }}
          />
          {p.unit}
        </span>
      )}
    </Line>
  );
}
