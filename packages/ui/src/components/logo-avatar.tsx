import { cn } from "@sunshine/ui/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "./avatar";

const sizes = {
  sm: { avatar: "size-6", fallback: "text-xs" },
  md: { avatar: "size-8", fallback: "text-sm" },
  lg: { avatar: "size-12", fallback: "text-base" },
} as const;

export function LogoAvatar({
  src,
  fallback,
  alt,
  size = "md",
  className,
}: {
  src?: string | null;
  fallback: string;
  alt?: string;
  size?: keyof typeof sizes;
  className?: string;
}) {
  const s = sizes[size];
  return (
    <Avatar className={cn("shrink-0", s.avatar, className)}>
      {/* bg-logo-bg stays solid light so transparent logo corners never reveal the fallback letter. */}
      <AvatarImage
        src={src || ""}
        alt={alt ?? ""}
        className="rounded-full bg-logo-bg object-contain"
      />
      <AvatarFallback className={cn("font-medium text-muted-foreground", s.fallback)}>
        {fallback?.slice(0, 1).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}
