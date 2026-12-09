const STEPS = ["Approve the manifest", "Enter its keys", "The strategy starts"];

/** Where the human is in the order an agent strategy goes live in. */
export function Steps(props: { current: 1 | 2 | 3 }) {
  return (
    <ol className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
      {STEPS.map((step, i) => (
        <li
          key={step}
          aria-current={i + 1 === props.current ? "step" : undefined}
          className={i + 1 === props.current ? "font-medium text-foreground" : undefined}
        >
          {`${i + 1}. ${step}`}
        </li>
      ))}
    </ol>
  );
}
