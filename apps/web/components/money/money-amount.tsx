import type { Money } from "@ambial/core/money";

import { formatMoney } from "./format-money";

export function MoneyAmount({ value }: { value: Money }) {
  return <span className="whitespace-nowrap tabular-nums">{formatMoney(value)}</span>;
}
