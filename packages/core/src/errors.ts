type ErrorCode =
  | "BAD_USER_INPUT"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "DUPLICATE_INVOICE"
  | "SUBMISSION_CONFLICT"
  | "AGENT_OUTPUT_INVALID"
  | "AGENT_UNAVAILABLE"
  | "PAYMENT_UNCERTAIN"
  | "INTERNAL_SERVER_ERROR"

/** Only construct with an explicitly user-safe message, never external error text. */
export class PayProofError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly field?: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
