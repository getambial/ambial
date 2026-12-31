"use client";

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { type HTMLAttributes, type ReactNode, useEffect, useRef } from "react";

import Link from "next/link";
import { cn } from "@/lib/utils";

const listStyle = "flex flex-row gap-4 overflow-x-auto border-b border-border sm:gap-6";
const tabStyle =
  "shrink-0 cursor-pointer border-0 border-b-2 border-transparent bg-transparent px-0 py-3 text-body text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 data-[active]:border-foreground data-[active]:font-medium data-[active]:text-foreground [@media(pointer:coarse)]:min-h-11";

/** Reveals an overflowing tab inside its horizontal strip without touching ancestor vertical scroll. */
function scrollTabHorizontallyIntoView(container: HTMLElement | null, tab: HTMLElement | null) {
  if (!container || !tab || container.scrollWidth <= container.clientWidth) return;
  const containerRect = container.getBoundingClientRect();
  const tabRect = tab.getBoundingClientRect();
  if (tabRect.left < containerRect.left) {
    container.scrollLeft -= containerRect.left - tabRect.left;
  } else if (tabRect.right > containerRect.right) {
    container.scrollLeft += tabRect.right - containerRect.right;
  }
}

export function PageTabs({
  label,
  items,
}: {
  label: string;
  items: { href: string; label: string; active: boolean }[];
}) {
  const navRef = useRef<HTMLElement>(null);
  const activeKey = items.find((item) => item.active)?.href ?? "";

  useEffect(() => {
    if (!activeKey) return;
    const active = navRef.current?.querySelector<HTMLElement>("[data-active]") ?? null;
    scrollTabHorizontallyIntoView(navRef.current, active);
  }, [activeKey]);

  return (
    <nav ref={navRef} aria-label={label} className={listStyle}>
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
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const active = document.getElementById(`${idPrefix}-tab-${value}`);
    if (active && listRef.current?.contains(active)) {
      scrollTabHorizontallyIntoView(listRef.current, active);
    }
  }, [idPrefix, value]);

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
        ref={listRef}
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
