/**
 * Main-process-only proof that steering preparation failed after a successful
 * negative receipt lookup and before agent.steer was called. Never construct
 * this for receipt lookup or dispatch failures: those may have been accepted.
 * The bridge checks identity, not a wire error code, to release queue ambiguity.
 */
export class SteeringNotDispatchedError extends Error {
  readonly errorCode: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SteeringNotDispatchedError";
    this.errorCode = cause && typeof cause === "object" && "errorCode" in cause
      ? cause.errorCode : undefined;
  }
}
