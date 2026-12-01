/**
 * src/errors.ts
 *
 * Application error classes - consolidated error hierarchy
 *
 * Top-level declarations:
 * - BaseAppError: Base error class for all application errors
 * - EmailError: Base class for email-related errors
 * - EmailCompositionError: Email composition failures
 * - QuotedHistoryError: Outlook-style quoted history could not be built (fixed reason code)
 * - EmailParsingError: Email parsing failures
 * - EmailThreadingError: Email threading failures
 * - EmailValidationError: Email validation failures
 * - AgentError: Base class for AI agent errors
 * - AgentTimeoutError: Agent/LLM timeout errors
 * - AgentAPIError / AgentValidationError: Agent API and validation failures
 * - StorageError: Base class for storage errors
 * - StorageNotFoundError: Document/resource not found
 * - StorageConnectionError / StorageValidationError: R2 connection and validation failures
 */

import type { QuoteFailureReason } from "./email/components/QuotedHistory";

/** Base error with a safe classification and recoverability flag. */
export abstract class BaseAppError extends Error {
  abstract readonly code: string;
  abstract readonly recoverable: boolean;

  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Base class for email errors. */
export abstract class EmailError extends BaseAppError {}

/** Reply composition failed. */
export class EmailCompositionError extends EmailError {
  readonly code = "EMAIL_COMPOSITION_ERROR";
  readonly recoverable = false;
}

/** Quote composition failure with a fixed content-free outcome reason. */
export class QuotedHistoryError extends EmailCompositionError {
  readonly reason: QuoteFailureReason;

  constructor(reason: QuoteFailureReason) {
    super("Quoted history could not be built");
    this.reason = reason;
  }
}

/** Email parsing failed. */
export class EmailParsingError extends EmailError {
  readonly code = "EMAIL_PARSING_ERROR";
  readonly recoverable = true;
}

/** Email thread construction failed. */
export class EmailThreadingError extends EmailError {
  readonly code = "EMAIL_THREADING_ERROR";
  readonly recoverable = true;
}

/** An email failed validation. */
export class EmailValidationError extends EmailError {
  readonly code = "EMAIL_VALIDATION_ERROR";
  readonly recoverable = false;
}

/** Base class for AI agent errors. */
export abstract class AgentError extends BaseAppError {}

/** The model call timed out. */
export class AgentTimeoutError extends AgentError {
  readonly code = "AGENT_TIMEOUT_ERROR";
  readonly recoverable = true;
}

/** The model API call failed. */
export class AgentAPIError extends AgentError {
  readonly code = "AGENT_API_ERROR";
  readonly recoverable = true;
}

/** The agent input or result failed validation. */
export class AgentValidationError extends AgentError {
  readonly code = "AGENT_VALIDATION_ERROR";
  readonly recoverable = false;
}

/** Base class for storage errors. */
export abstract class StorageError extends BaseAppError {}

/** The requested resource is missing. */
export class StorageNotFoundError extends StorageError {
  readonly code = "STORAGE_NOT_FOUND";
  readonly recoverable = false;
}

/** The storage operation failed. */
export class StorageConnectionError extends StorageError {
  readonly code = "STORAGE_CONNECTION_ERROR";
  readonly recoverable = true;
}

/** A storage input or result failed validation. */
export class StorageValidationError extends StorageError {
  readonly code = "STORAGE_VALIDATION_ERROR";
  readonly recoverable = false;
}
