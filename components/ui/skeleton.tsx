/** Warm shimmer-free placeholder. Never a spinner-of-doom. */
export function Skeleton({
  className = "",
  rounded = "md",
}: {
  className?: string;
  rounded?: "sm" | "md" | "lg" | "full";
}) {
  const radius = {
    sm: "rounded-md",
    md: "rounded-xl",
    lg: "rounded-2xl",
    full: "rounded-full",
  }[rounded];

  return (
    <div
      aria-hidden
      className={`bg-raised animate-pulse ${radius} ${className}`}
      style={{ animationDuration: "1.6s" }}
    />
  );
}
