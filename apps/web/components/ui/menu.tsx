"use client";

import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { Check } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { cn } from "@/lib/utils";

export type MenuProps = {
  /** The element that opens the menu, usually a button. */
  trigger: ReactElement;
  children: ReactNode;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  /** Matches the popup to the trigger's width. */
  matchTriggerWidth?: boolean;
};

/**
 * A short list of actions or choices opened from a trigger. Base UI handles focus, arrow keys,
 * typeahead, Escape and focus return.
 */
export function Menu({
  trigger,
  children,
  align = "start",
  side = "bottom",
  matchTriggerWidth = false,
}: MenuProps) {
  return (
    <MenuPrimitive.Root>
      <MenuPrimitive.Trigger render={trigger} />
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner side={side} align={align} sideOffset={6} className="z-[70]">
          <MenuPrimitive.Popup
            data-slot="menu"
            className={cn(
              "grid max-h-[var(--available-height)] min-w-[200px] overflow-y-auto rounded-lg border border-border bg-card p-1 text-body text-foreground shadow-overlay outline-none transition-[opacity,transform] duration-150 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0 motion-reduce:transition-none",
              matchTriggerWidth && "w-[var(--anchor-width)]",
            )}
          >
            {children}
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
}

export type MenuItemProps = {
  children: ReactNode;
  icon?: ReactNode;
  /** Marks the current choice with a check and `aria-current`. */
  current?: boolean;
  disabled?: boolean;
  onSelect: () => void;
};

export function MenuItem({ children, icon, current = false, disabled, onSelect }: MenuItemProps) {
  return (
    <MenuPrimitive.Item
      data-slot="menu-item"
      disabled={disabled}
      onClick={onSelect}
      aria-current={current ? "true" : undefined}
      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-selection data-[highlighted]:text-foreground [&_svg]:size-4 [&_svg]:shrink-0 [@media(pointer:coarse)]:min-h-11"
    >
      {icon ? (
        <span
          className="inline-grid size-5 shrink-0 place-items-center text-muted-foreground"
          aria-hidden="true"
        >
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {current ? <Check className="text-foreground" aria-hidden="true" /> : null}
    </MenuPrimitive.Item>
  );
}

export function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <MenuPrimitive.Group className="grid">
      <MenuPrimitive.GroupLabel className="px-2.5 pt-1.5 pb-1 text-caption text-muted-foreground">
        {label}
      </MenuPrimitive.GroupLabel>
      {children}
    </MenuPrimitive.Group>
  );
}

export function MenuSeparator() {
  return <MenuPrimitive.Separator className="-mx-1 my-1 h-px bg-border" />;
}
