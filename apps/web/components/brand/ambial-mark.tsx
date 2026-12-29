import { cn } from "@/lib/utils";

/** The Ambial pebble mark outline with its eye cut out. */
const PEBBLE_PATH = "M9 8C16 2 30 5 32 15c2 10-6 18-17 17C5 31 2 14 9 8Z";
const PEBBLE_EYE = "M22.5 9.4a3.6 3.6 0 1 0 0 7.2 3.6 3.6 0 0 0 0-7.2Z";

/** The vector Ambial mark. Decorative by default; pass `title` when it stands alone. */
export function AmbialMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      viewBox="0 0 36 36"
      className={cn("size-7 text-primary", className)}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path fill="currentColor" fillRule="evenodd" d={PEBBLE_PATH + PEBBLE_EYE} />
    </svg>
  );
}
