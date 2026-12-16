/**
 * src/email/utils/LogRedaction.ts
 *
 * Privacy-preserving helpers for email-path log fields (no addresses, subjects, or bodies)
 *
 * Top-level declarations:
 * - EMAIL_REF_HEADER: Internal header the Worker sets so UserAgent logs reuse the same emailRef
 * - OTHER_ERROR_NAME / OTHER_ERROR_CODE: Fixed classifications for error names/codes not allowlisted
 * - toLoggableErrorName: Maps an error name to an allowlisted value or OTHER_ERROR_NAME
 * - toLoggableErrorCode: Maps an error code to an allowlisted value or OTHER_ERROR_CODE
 * - getAiUpstreamCode: Extracts only the numeric Workers AI error code from a binding error
 * - TOOL_READ_REASONS / ToolReadReason: Fixed read_file research outcome codes
 * - ToolReadDiagnostics / LoggableToolReadDiagnostics: Read_file research log fields (counts, fixed reason)
 * - toLoggableToolReadDiagnostics: Keeps only allowlisted read_file counts and the fixed reason
 * - QuoteDiagnostics / LoggableQuoteDiagnostics: Quoted-history log fields (flags, counts, fixed reason)
 * - toLoggableQuoteDiagnostics: Keeps only allowlisted boolean/count/reason quoted-history fields
 * - SentZoneDiagnostics / LoggableSentZoneDiagnostics: Quoted Sent: zone log fields (source, offset, flag, reason)
 * - toLoggableSentZoneDiagnostics: Keeps only allowlisted Sent: zone fields
 * - omitUndefinedFields: Drops absent fields from validated log objects
 * - getLogSafeDomain: Extracts a log-safe domain from an email address
 * - createEmailRef: Generates a random per-message correlation id
 * - getEmailRefFromHeaders: Reads the Worker-assigned emailRef, or generates a fresh one
 */

import { z } from "zod";
import type { SentZoneReason, SentZoneSource } from "../../agents/utils/SentTimeZone";
import type { QuoteFailureReason } from "../components/QuotedHistory";
import { normalizeEmailAddress } from "./EmailNormalizer";

/** Internal header the Worker sets before routing; the UserAgent logs reuse its value. */
export const EMAIL_REF_HEADER = "x-caf-gpt-email-ref";

/** Logged in place of any error name that is not on the allowlist. */
export const OTHER_ERROR_NAME = "OtherError";

/** Logged in place of any error code that is not on the allowlist. */
export const OTHER_ERROR_CODE = "other";

const SAFE_DOMAIN_PATTERN = /^[a-z0-9.-]{1,253}$/;
const EMAIL_REF_PATTERN = /^[0-9a-f]{16}$/;
const EMAIL_REF_HEX_LENGTH = 16;

/** Error names known to be fixed class names (JS built-ins, platform, app, and AI SDK errors). */
const LOGGABLE_ERROR_NAMES: ReadonlySet<string> = new Set(
  `Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError
AbortError TimeoutError NetworkError DataError OperationError NotSupportedError
InvalidStateError DOMException ZodError UnknownError EmailCompositionError QuotedHistoryError
EmailParsingError EmailThreadingError EmailValidationError AgentTimeoutError AgentAPIError
AgentValidationError StorageNotFoundError StorageConnectionError StorageValidationError
InferenceUpstreamError AiInternalError CloudflareAIError AI_APICallError AI_DownloadError
AI_DecisionUnsupportedQuestionTypeError AI_DecisionRefusalError AI_ExtractionRefusalError
AI_ExtractionUnsupportedFieldTypeError AI_NoSuchProviderReferenceError AI_NoTranslationGeneratedError
AI_StreamProviderError AI_ToolChoiceViolationError AI_StreamAlreadyConsumedError
AI_EmptyResponseBodyError AI_InvalidArgumentError AI_InvalidDataContentError
AI_InvalidMessageRoleError AI_InvalidPromptError AI_InvalidResponseDataError
AI_InvalidStreamPartError AI_InvalidToolApprovalError AI_InvalidToolInputError
AI_JSONParseError AI_LoadAPIKeyError AI_LoadSettingError AI_MessageConversionError
AI_MissingToolResultsError AI_NoContentGeneratedError AI_NoImageGeneratedError
AI_NoObjectGeneratedError AI_NoOutputGeneratedError AI_NoSpeechGeneratedError
AI_NoSuchModelError AI_NoSuchProviderError AI_NoSuchToolError AI_NoTranscriptGeneratedError
AI_NoVideoGeneratedError AI_RetryError AI_TooManyEmbeddingValuesForCallError
AI_ToolCallNotFoundForApprovalError AI_ToolCallRepairError AI_TypeValidationError
AI_UIMessageStreamError AI_UnsupportedFunctionalityError AI_UnsupportedModelVersionError`.split(
    /\s+/
  )
);

/** Error codes known to be fixed values (app error codes from src/errors.ts). */
const LOGGABLE_ERROR_CODES: ReadonlySet<string> = new Set(
  `EMAIL_COMPOSITION_ERROR EMAIL_PARSING_ERROR EMAIL_THREADING_ERROR EMAIL_VALIDATION_ERROR
AGENT_TIMEOUT_ERROR AGENT_API_ERROR AGENT_VALIDATION_ERROR STORAGE_NOT_FOUND
STORAGE_CONNECTION_ERROR STORAGE_VALIDATION_ERROR`.split(/\s+/)
);

/** Workers AI binding error names whose message starts with a numeric `<code>: ` prefix. */
const AI_BINDING_ERROR_NAMES: ReadonlySet<string> = new Set([
  "InferenceUpstreamError",
  "AiInternalError",
]);

/** Leading numeric code of a Workers AI binding error message (digits only, nothing after the colon). */
const AI_UPSTREAM_CODE_PATTERN = /^(\d{1,6}):/;

/** Takes only the leading numeric code of a Workers AI binding error; never its message. */
export function getAiUpstreamCode<ErrorValue>(error: ErrorValue): number | undefined {
  if (!(error instanceof Error) || !AI_BINDING_ERROR_NAMES.has(error.name)) return undefined;
  const match = AI_UPSTREAM_CODE_PATTERN.exec(error.message);

  return match ? Number(match[1]) : undefined;
}

/** Fixed, content-free outcome codes of a DOAD/QR&O read_file research run; safe to log. */
export const TOOL_READ_REASONS = [
  "read_ok",
  "empty_question",
  "index_no_rows",
  "bad_call_budget_exhausted",
  "call_limit_exceeded",
  "tool_failed",
  "tool_input_invalid",
  "step_limit_reached",
  "no_successful_reads",
  "no_accepted_answer",
] as const;

/** One fixed read_file research outcome code. */
export type ToolReadReason = (typeof TOOL_READ_REASONS)[number];

/** Read_file research facts a caller may offer for logging (counts and a fixed reason only). */
export interface ToolReadDiagnostics {
  readReason?: ToolReadReason;
  totalCalls?: number;
  successfulReads?: number;
  badCalls?: number;
  steps?: number;
  indexRows?: number;
  skippedRows?: number;
}

/** Non-negative integer count, or dropped (strings, NaN, negatives, and other types never pass). */
const LoggableCountSchema = z.number().int().nonnegative().optional().catch(undefined);

/** Allowlisted read_file research log fields; unknown keys (ids, titles, text) are stripped. */
const ToolReadDiagnosticsLogSchema = z
  .object({
    readReason: z.enum(TOOL_READ_REASONS).optional().catch(undefined),
    totalCalls: LoggableCountSchema,
    successfulReads: LoggableCountSchema,
    badCalls: LoggableCountSchema,
    steps: LoggableCountSchema,
    indexRows: LoggableCountSchema,
    skippedRows: LoggableCountSchema,
  })
  .catch({});

/** Read_file research log fields after the allowlist. */
export type LoggableToolReadDiagnostics = z.infer<typeof ToolReadDiagnosticsLogSchema>;

/** Projects only allowlisted reason/count fields, omitting absent or invalid values. */
export function toLoggableToolReadDiagnostics(
  diagnostics: ToolReadDiagnostics
): LoggableToolReadDiagnostics {
  const { readReason, totalCalls, successfulReads, badCalls, steps, indexRows, skippedRows } =
    ToolReadDiagnosticsLogSchema.parse(diagnostics);

  return omitUndefinedFields({
    readReason,
    totalCalls,
    successfulReads,
    badCalls,
    steps,
    indexRows,
    skippedRows,
  });
}

/** Quoted-history facts a caller may offer for logging (flags, counts, and a fixed reason). */
export interface QuoteDiagnostics {
  quotedHistoryIncluded: boolean;
  quotedHtml?: boolean;
  quoteSourceBytes?: number;
  quoteRemovedNodes?: number;
  quoteFailureReason?: QuoteFailureReason;
}

/** Allowlisted quoted-history log fields; strings other than the fixed reasons never pass. */
const QuoteDiagnosticsLogSchema = z.object({
  quotedHistoryIncluded: z.boolean().catch(false),
  quotedHtml: z.boolean().optional().catch(undefined),
  quoteSourceBytes: LoggableCountSchema,
  quoteRemovedNodes: LoggableCountSchema,
  quoteFailureReason: z
    .enum([
      "quote_missing_headers",
      "quote_missing_sender",
      "quote_missing_date",
      "quote_sanitize_failed",
    ])
    .optional()
    .catch(undefined),
});

/** Quoted-history log fields after the allowlist (unknown keys stripped). */
export type LoggableQuoteDiagnostics = z.infer<typeof QuoteDiagnosticsLogSchema>;

/** Projects only quote flags/counts and fixed failure reasons, never header or body data. */
export function toLoggableQuoteDiagnostics(
  diagnostics: QuoteDiagnostics
): LoggableQuoteDiagnostics {
  const {
    quotedHistoryIncluded,
    quotedHtml,
    quoteSourceBytes,
    quoteRemovedNodes,
    quoteFailureReason,
  } = QuoteDiagnosticsLogSchema.parse(diagnostics);

  return omitUndefinedFields({
    quotedHistoryIncluded,
    quotedHtml,
    quoteSourceBytes,
    quoteRemovedNodes,
    quoteFailureReason,
  });
}

/** Quoted Sent: zone facts a caller may offer for logging (no quoted text, times, or IDs). */
export interface SentZoneDiagnostics {
  source: SentZoneSource;
  offsetMinutes?: number;
  lineFound: boolean;
  reason?: SentZoneReason;
}

/** Allowlisted Sent: zone log fields; strings other than the fixed enums never pass. */
const SentZoneDiagnosticsLogSchema = z.object({
  source: z.enum(["learned", "saved", "default"]).catch("default"),
  offsetMinutes: z.number().int().min(-720).max(840).optional().catch(undefined),
  lineFound: z.boolean().catch(false),
  reason: z
    .enum([
      "quoted_sent_unparseable",
      "quoted_sent_no_record",
      "quoted_sent_unmatched",
      "quoted_sent_ambiguous",
      "quoted_sent_storage_failed",
    ])
    .optional()
    .catch(undefined),
});

/** Sent: zone log fields after the allowlist. */
export interface LoggableSentZoneDiagnostics {
  quoteSentZoneSource: SentZoneSource;
  quoteSentLineFound: boolean;
  quoteSentOffsetMinutes?: number;
  quoteSentReason?: SentZoneReason;
}

/** Projects source, offset, found flag and fixed reason; never quoted times, addresses or IDs. */
export function toLoggableSentZoneDiagnostics(
  diagnostics: SentZoneDiagnostics
): LoggableSentZoneDiagnostics {
  const { source, lineFound, offsetMinutes, reason } =
    SentZoneDiagnosticsLogSchema.parse(diagnostics);

  return omitUndefinedFields({
    quoteSentZoneSource: source,
    quoteSentLineFound: lineFound,
    quoteSentOffsetMinutes: offsetMinutes,
    quoteSentReason: reason,
  });
}

/** Drops undefined own fields after the caller validates the log object. */
function omitUndefinedFields<Fields extends object>(fields: Fields): Fields {
  const result = { ...fields };

  for (const [key, value] of Object.entries(result)) {
    if (value === undefined) Reflect.deleteProperty(result, key);
  }

  return result;
}

/** Returns an allowlisted error name, or the fixed placeholder to avoid leaking content. */
export function toLoggableErrorName(name: string | undefined): string {
  return name !== undefined && LOGGABLE_ERROR_NAMES.has(name) ? name : OTHER_ERROR_NAME;
}

/** Returns an allowlisted error code, or the fixed placeholder. */
export function toLoggableErrorCode(code: string): string {
  return LOGGABLE_ERROR_CODES.has(code) ? code : OTHER_ERROR_CODE;
}

/** Extracts a validated lowercase domain only; display names and local parts never pass. */
export function getLogSafeDomain(address?: string | null): string {
  const normalized = normalizeEmailAddress(address);
  const at = normalized.lastIndexOf("@");

  if (at < 0) return "";
  const domain = normalized.slice(at + 1);

  return SAFE_DOMAIN_PATTERN.test(domain) ? domain : "invalid";
}

/** Generates a random 16-hex correlation ID independent of message content and Message-ID. */
export function createEmailRef(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, EMAIL_REF_HEX_LENGTH);
}

/** Reuses the Worker's well-formed emailRef, or generates a fresh one. */
export function getEmailRefFromHeaders(headers: Headers): string {
  const value = headers.get(EMAIL_REF_HEADER)?.trim().toLowerCase() ?? "";

  return EMAIL_REF_PATTERN.test(value) ? value : createEmailRef();
}
