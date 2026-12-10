import type { ErrorComponentProps } from "@tanstack/react-router";
import { errorText } from "@/lib/error-text";

/** What a page shows when its data could not be loaded, in the console's own words. */
export function RouteError({ error }: ErrorComponentProps) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col px-6 py-12">
      <p role="alert" className="text-sm text-destructive">
        {errorText(error)}
      </p>
    </div>
  );
}
