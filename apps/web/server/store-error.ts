export type StoreErrorCode = "not-found" | "conflict" | "validation";

export class StoreError<Code extends StoreErrorCode = StoreErrorCode> extends Error {
  constructor(
    public readonly code: Code,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}
