import { addMoney, createMoney, type Money, serializeMoney } from "../money/index.ts";

export function previewLoanRepayment({
  balanceOnDate,
  lowestBalanceFromDate,
  withdrawal,
}: {
  balanceOnDate: Money;
  lowestBalanceFromDate: Money;
  withdrawal: Money;
}) {
  if (withdrawal.minorUnits >= 0n) throw new RangeError("A repayment requires a withdrawal.");
  const after = addMoney(balanceOnDate, withdrawal);
  const lowestAfter = addMoney(lowestBalanceFromDate, withdrawal);
  return {
    before: serializeMoney(balanceOnDate),
    repayment: serializeMoney(createMoney(-withdrawal.minorUnits, withdrawal.currency)),
    after: serializeMoney(after),
    eligible: after.minorUnits >= 0n && lowestAfter.minorUnits >= 0n,
  };
}
