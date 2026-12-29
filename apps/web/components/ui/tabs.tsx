"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import type { HTMLAttributes, ReactNode } from "react";

import Link from "next/link";
import { cn } from "@/lib/utils";

const listStyle = "flex flex-row gap-6 overflow-x-auto border-b border-border";
const tabStyle =
  "shrink-0 cursor-pointer border-0 border-b-2 border-transparent bg-transparent px-0 py-3 text-body text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 data-[active]:border-foreground data-[active]:font-medium data-[active]:text-foreground [@media(pointer:coarse)]:min-h-11";

export function PageTabs({
  label,
  items,
}: {
  label: string;
  items: { href: string; label: string; active: boolean }[];
}) {
  return (
    <nav aria-label={label} className={listStyle}>
      {items.map((item) => (
        <Link
          key={item.label}
          href={item.href}
          aria-current={item.active ? "page" : undefined}
          data-active={item.active ? "" : undefined}
          className={tabStyle}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export type TabItem = {
  id: string;
  label: ReactNode;
  disabled?: boolean;
};

export type TabsProps = Omit<HTMLAttributes<HTMLDivElement>, "onChange"> & {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  idPrefix: string;
};

export function Tabs({ items, value, onChange, idPrefix, className, ...props }: TabsProps) {
  return (
    <TabsPrimitive.Root
      value={value}
      data-slot="tabs"
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string") onChange(nextValue);
      }}
      className="contents"
    >
      <TabsPrimitive.List
        {...props}
        data-slot="tabs-list"
        activateOnFocus={false}
        loopFocus
        className={cn(listStyle, className)}
      >
        {items.map((item) => (
          <TabsPrimitive.Tab
            key={item.id}
            data-slot="tabs-trigger"
            id={`${idPrefix}-tab-${item.id}`}
            aria-controls={`${idPrefix}-panel-${item.id}`}
            value={item.id}
            disabled={item.disabled}
            className={tabStyle}
          >
            {item.label}
          </TabsPrimitive.Tab>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}
