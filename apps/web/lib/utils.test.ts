import { expect, it } from "vitest";

import { cn } from "./utils";

it("keeps the card title size independent of its colour", () => {
  expect(cn("text-body font-medium text-foreground")).toBe("text-body font-medium text-foreground");
  expect(cn("text-body text-foreground", "text-caption")).toBe("text-foreground text-caption");
});
