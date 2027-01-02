import { cva } from "class-variance-authority";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md";
export type ButtonShape = "pill" | "rounded";

export const buttonVariants = cva(
  "inline-flex min-w-0 shrink-0 cursor-pointer items-center justify-center border font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-busy:cursor-progress [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary:
          "border-primary bg-primary text-primary-foreground shadow-action hover:bg-primary-hover",
        secondary: "border-input bg-card text-foreground hover:bg-muted",
        ghost:
          "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        danger:
          "border-destructive bg-destructive text-destructive-foreground hover:bg-destructive-hover",
      },
      size: {
        xs: "min-h-7 gap-1.5 px-2.5 py-0.5 text-caption [&_svg]:size-3.5 [@media(pointer:coarse)]:min-h-11",
        sm: "min-h-9 gap-2 px-3 py-1 text-caption [&_svg]:size-4 [@media(pointer:coarse)]:min-h-11",
        md: "min-h-10 gap-2 px-4 py-2 text-body [&_svg]:size-4 [@media(pointer:coarse)]:min-h-11",
      },
      shape: {
        pill: "rounded-full",
        rounded: "rounded-md",
      },
      iconOnly: {
        true: "px-0 py-0",
        false: "",
      },
    },
    compoundVariants: [
      { size: "xs", iconOnly: true, className: "size-7 [@media(pointer:coarse)]:size-11" },
      { size: "sm", iconOnly: true, className: "size-8 [@media(pointer:coarse)]:size-11" },
      { size: "md", iconOnly: true, className: "size-10 [@media(pointer:coarse)]:size-11" },
    ],
    defaultVariants: {
      variant: "secondary",
      size: "md",
      shape: "pill",
      iconOnly: false,
    },
  },
);
