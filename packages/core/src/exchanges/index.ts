import { deserializeMoney, type SerializedMoney } from "../money/index.ts";

export type ExchangeLeg = {
  id: string;
  provider: string;
  reference: string;
  completedDate: string;
  amount: SerializedMoney;
  paymentAmount: SerializedMoney;
  originalAmount: SerializedMoney;
};

function equalAmount(left: SerializedMoney, right: SerializedMoney) {
  return (
    left.currency === right.currency &&
    deserializeMoney(left).minorUnits === deserializeMoney(right).minorUnits
  );
}

function oppositeLegs(left: ExchangeLeg, right: ExchangeLeg) {
  const leftMovement = deserializeMoney(left.amount).minorUnits;
  const rightMovement = deserializeMoney(right.amount).minorUnits;
  const leftPayment = deserializeMoney(left.paymentAmount).minorUnits;
  const rightPayment = deserializeMoney(right.paymentAmount).minorUnits;
  return (
    left.id !== right.id &&
    left.completedDate === right.completedDate &&
    left.amount.currency !== right.amount.currency &&
    left.amount.currency === left.paymentAmount.currency &&
    right.amount.currency === right.paymentAmount.currency &&
    leftMovement * rightMovement < 0n &&
    leftMovement * leftPayment > 0n &&
    rightMovement * rightPayment > 0n &&
    equalAmount(left.originalAmount, right.paymentAmount) &&
    equalAmount(right.originalAmount, left.paymentAmount)
  );
}

export function pairExchangeLegs(legs: readonly ExchangeLeg[]): Map<string, string> {
  const groups = new Map<string, ExchangeLeg[]>();
  for (const leg of legs) {
    if (!leg.reference.trim()) continue;
    const key = JSON.stringify([leg.provider, leg.reference]);
    const group = groups.get(key) ?? [];
    group.push(leg);
    groups.set(key, group);
  }
  const pairs = new Map<string, string>();
  for (const group of groups.values()) {
    const [left, right] = group;
    if (group.length !== 2 || !left || !right || !oppositeLegs(left, right)) continue;
    pairs.set(left.id, right.id);
    pairs.set(right.id, left.id);
  }
  return pairs;
}
