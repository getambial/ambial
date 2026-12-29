import { cva } from "class-variance-authority";

export const fieldControlVariants = cva(
  "min-h-10 w-full min-w-0 rounded-md border border-input bg-card px-3 py-2 text-body text-foreground transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 [@media(pointer:coarse)]:min-h-11",
);
