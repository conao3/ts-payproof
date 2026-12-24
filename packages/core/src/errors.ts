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
  | "RATE_LIMITED"
  | "INTERNAL_SERVER_ERROR"

/** Only construct with an explicitly user-safe message, never external error text. */
export class PayProofError extends Error {
  readonly code: ErrorCode
  readonly field?: string

  constructor(code: ErrorCode, message: string, field?: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.field = field
  }
}
