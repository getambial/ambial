import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { messageFormat, type MessageKey } from "./index";

export function rich(key: MessageKey, values: Record<string, ReactNode>): ReactNode {
  return Children.toArray(
    messageFormat(key)
      .formatToParts<ReactNode>(values)
      .map((part, index) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: Message parts have a fixed order in the active catalogue.
        isValidElement(part.value) ? cloneElement(part.value, { key: index }) : part.value,
      ),
  );
}
