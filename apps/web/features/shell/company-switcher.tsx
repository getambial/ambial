"use client";

import { t } from "@/i18n";

import { ChevronsUpDown, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

import { Menu, MenuGroup, MenuItem, MenuSeparator } from "@/components/ui/menu";
import { useShell } from "./shell-context";

function initial(name: string) {
  return name.trim().charAt(0).toUpperCase() || "?";
}

export function CompanySwitcher() {
  const { company, companies } = useShell();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Menu
      matchTriggerWidth
      trigger={
        <button
          type="button"
          aria-label={t("company.switchCompany", { name: company.name })}
          aria-busy={pending || undefined}
          className="flex min-h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-body text-foreground transition-colors outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-focus data-[popup-open]:bg-card [@media(pointer:coarse)]:min-h-11"
        >
          <span
            aria-hidden="true"
            className="grid size-6 shrink-0 place-items-center rounded-sm bg-avatar text-caption leading-none font-medium text-foreground"
          >
            {initial(company.name)}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">
            {pending ? t("company.switching") : company.name}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      }
    >
      <MenuGroup label={t("company.companies")}>
        {companies.map((option) => (
          <MenuItem
            key={option.id}
            current={option.id === company.id}
            icon={
              <span className="grid size-5 place-items-center rounded-sm bg-muted text-caption leading-none font-medium text-foreground">
                {initial(option.name)}
              </span>
            }
            onSelect={() => {
              if (option.id === company.id) return;
              startTransition(() => router.push(`/app/companies/${option.id}`));
            }}
          >
            {option.name}
          </MenuItem>
        ))}
      </MenuGroup>
      <MenuSeparator />
      <MenuItem icon={<Plus />} onSelect={() => router.push("/app/companies/new")}>
        {t("company.addACompany")}
      </MenuItem>
    </Menu>
  );
}
