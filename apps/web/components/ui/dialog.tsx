"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { PanelLeftClose, X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { IconButton } from "./icon-button";

export function Dialog({
  eyebrow,
  title,
  children,
  onClose,
  placement = "center",
  closeLabel = t("controls.closeDialog"),
}: {
  eyebrow?: string;
  title: string;
  children: ReactNode;
  onClose: () => void;
  placement?: "center" | "right";
  closeLabel?: string;
}) {
  const right = placement === "right";

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPrimitive.Portal data-slot="dialog-portal">
        <DialogPrimitive.Backdrop
          data-slot="dialog-overlay"
          className="fixed inset-0 z-[60] bg-foreground/25 backdrop-blur-[6px] transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 motion-reduce:transition-none"
        />
        <DialogPrimitive.Popup
          data-slot="dialog-content"
          finalFocus
          className={cn(
            "fixed z-[61] overflow-y-auto text-foreground transition-[opacity,transform] duration-150 outline-none motion-reduce:transition-none",
            right
              ? "inset-y-0 right-0 h-dvh w-[min(460px,100vw)] overscroll-contain border-l border-border bg-subtle shadow-overlay data-[ending-style]:translate-x-full data-[starting-style]:translate-x-full"
              : "top-1/2 left-1/2 max-h-[calc(100dvh-40px)] w-[min(570px,calc(100%-40px))] -translate-x-1/2 -translate-y-1/2 rounded-floating bg-card shadow-[0_0_0_1px_rgb(255_255_255_/_75%),0_0_0_9px_rgb(255_255_255_/_22%),var(--ctx-shadow-overlay)] data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
          )}
        >
          <div
            className={cn(
              "flex items-start justify-between gap-4 border-b border-border px-6 pt-6 pb-4",
              right && "sticky top-0 z-10 bg-subtle",
            )}
          >
            <div>
              {eyebrow ? (
                <span className="mb-1.5 block text-caption font-medium text-muted-foreground">
                  {eyebrow}
                </span>
              ) : null}
              <DialogPrimitive.Title
                data-slot="dialog-title"
                className="text-section font-medium tracking-[-0.025em]"
              >
                {title}
              </DialogPrimitive.Title>
            </div>
            <DialogPrimitive.Close
              data-slot="dialog-close"
              className="inline-grid size-10 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background [&_svg]:size-4 [@media(pointer:coarse)]:size-11"
              aria-label={closeLabel}
            >
              <X aria-hidden="true" />
            </DialogPrimitive.Close>
          </div>
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export function DialogDrawer({
  open,
  onOpenChange,
  title,
  trigger,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  trigger: ReactElement;
  children: ReactNode;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Trigger render={trigger} />
      <DialogPrimitive.Portal data-slot="dialog-drawer-portal">
        <DialogPrimitive.Backdrop
          data-slot="dialog-drawer-overlay"
          className="fixed inset-0 z-[60] bg-foreground/30 transition-opacity duration-150 data-[ending-style]:opacity-0 data-[starting-style]:opacity-0 motion-reduce:transition-none"
        />
        <DialogPrimitive.Popup
          data-slot="dialog-drawer-content"
          className="fixed inset-y-0 left-0 z-[61] h-dvh w-[var(--ctx-sidebar-width)] overflow-hidden bg-shell text-foreground shadow-overlay transition-transform duration-150 outline-none data-[ending-style]:-translate-x-full data-[starting-style]:-translate-x-full motion-reduce:transition-none"
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          <DialogPrimitive.Close
            className="absolute top-4 right-3.5 z-30"
            render={
              <IconButton label={t("controls.closePanel", { title: title.toLowerCase() })}>
                <PanelLeftClose />
              </IconButton>
            }
          />
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
