import { Input, type InputProps } from "@sunshine/ui/components/motion/input";

/**
 * beUI's Input, set on the page's left edge and at DESIGN.md's sizes: its label and error line
 * are indented 4px and the error is 12px as shipped, and its icons are 16px.
 */
export function Field(props: InputProps) {
  return (
    <Input
      {...props}
      classNames={{
        label: "px-0",
        errorMessage: "px-0 text-sm",
        leftIcon: "[&_svg]:size-[18px]",
        rightIcon: "[&_svg]:size-[18px]",
        ...props.classNames,
      }}
    />
  );
}
