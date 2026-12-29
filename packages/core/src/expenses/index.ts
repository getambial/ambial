import { addMoney, createMoney, type Money } from "../money/index.ts";

export type ExpenseMovementKind = "card-payment" | "bank-fee" | "bank-transfer" | "other";

export function expenseAmount(kind: ExpenseMovementKind, movement: Money): Money | null {
  const validated = createMoney(movement.minorUnits, movement.currency);
  if (
    (kind !== "card-payment" && kind !== "bank-fee" && kind !== "bank-transfer") ||
    validated.minorUnits >= 0n
  )
    return null;
  return createMoney(-validated.minorUnits, validated.currency);
}

export function cardExpenseAmount(kind: "card-payment" | "other", movement: Money): Money | null {
  return expenseAmount(kind === "card-payment" ? kind : "other", movement);
}

export function expensePerformance(
  income: Money,
  expenses: Money,
): { income: Money; expenses: Money; profit: Money } {
  const validatedIncome = createMoney(income.minorUnits, income.currency);
  const validatedExpenses = createMoney(expenses.minorUnits, expenses.currency);
  const profit = addMoney(
    validatedIncome,
    createMoney(-validatedExpenses.minorUnits, validatedExpenses.currency),
  );
  return { income: validatedIncome, expenses: validatedExpenses, profit };
}
