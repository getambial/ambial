"use client";

import { t } from "@/i18n";

import { Menu as MenuIcon } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import { DialogDrawer } from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import { Sidebar } from "./sidebar";

/** Opens the sidebar as a drawer below the large breakpoint. Navigating closes it. */
export function MobileSidebarButton() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  // biome-ignore lint/correctness/useExhaustiveDependencies: close whenever the page changes.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);
  return (
    <DialogDrawer
      open={open}
      onOpenChange={setOpen}
      title={t("company.sidebar")}
      trigger={
        <IconButton label={t("company.openSidebar")} className="-ml-2 lg:hidden">
          <MenuIcon />
        </IconButton>
      }
    >
      <Sidebar />
    </DialogDrawer>
  );
}
