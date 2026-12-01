/**
 * src/agents/UserAgent.ts — per-user email delivery, thread history and memory.
 * - UserAgentState / MemoryUpdateTask: Durable state and scheduled memory input.
 * - getUserAgentId: Encodes a normalized sender for routing.
 * - UserAgent: Handles mail and scheduled maintenance.
 */

import { Agent } from "agents";
import type { AgentEmail } from "agents/email";
import PostalMime, { type Address } from "postal-mime";
import type { AppConfig } from "../config";
import { createConfig } from "../config";
import {
  buildQuotedHistory,
  formatOutlookMailbox,
  formatQuotedContent,
  HtmlEmailComposer,
  OUTLOOK_SENT_TIME_ZONE,
} from "../email/components";
import type { ParsedEmailData } from "../email/types";
import { detectAutoReply } from "../email/utils/EmailLoopGuard";
import {
  getEmailRefFromHeaders,
  getLogSafeDomain,
  toLoggableQuoteDiagnostics,
  toLoggableSentZoneDiagnostics,
} from "../email/utils/LogRedaction";
import { normalizeEmailAddress } from "../email/utils/EmailNormalizer";
import {
  isValidMessageId,
  parseMessageIdList,
  validateEmailContent,
} from "../email/utils/EmailValidator";
import { ERROR_RESPONSE_TEMPLATES } from "../email/utils/ErrorResponseTemplates";
import { htmlToText } from "../email/utils/HtmlToText";
import { buildOutlookThreadHeaders } from "../email/utils/OutlookThreading";
import { normalizeReplySubject } from "../email/utils/ReplySubject";
import { describeThreadTopic } from "../email/utils/ThreadTopicDiagnostics";
import {
  isAuthorizedEmailAddress,
  type ResolvedReplyRecipients,
  resolveReplyRecipients,
} from "../email/utils/ReplyRecipients";
import { EmailValidationError, QuotedHistoryError } from "../errors";
import { getSafeErrorMetadata, Logger } from "../Logger";
import { AgentCoordinator } from "./AgentCoordinator";
import {
  MEMORY_MAX_CONTENT_LENGTH,
  type MemoryVersion,
  retainMemoryVersions,
} from "./memoryPolicy";
import { MemoryFooAgent } from "./sub-agents";
import {
  pruneSentTimes,
  recordReplySentTime,
  resolveSentZone,
  type SentZoneDecision,
  saveSentOffset,
} from "./utils/SentTimeZone";
import {
  loadThreadHistory,
  pruneThreadHistory,
  recordThreadTurn,
  THREAD_HISTORY_MAX_CHARS,
  THREAD_HISTORY_PRUNE_INTERVAL_SECONDS,
  type ThreadLookup,
} from "./utils/ThreadHistory";

const REFERENCES_MAX_LENGTH = 1000;

export interface UserAgentState {
  memory: string;
  versions: MemoryVersion[];
}

interface MemoryUpdateTask {
  emailContext: string;
  agentReply: string;
}

/** Terminal outcome of one inbound email invocation. */
type InboundOutcome = "replied" | "skipped" | "error";

/** Result of the sender-only error reply attempt on the error path. */
type ErrorReplyStatus = "sent" | "failed" | "skipped_unauthorized" | "not_attempted";

/** Content-free fields attached to every inbound email log line. */
interface InboundLogContext {
  emailRef: string;
  senderDomain: string;
}

/** Content-free result of the normal reply send. */
interface SentReply {
  messageId?: string;
  outlookThreaded: boolean;
  quotedHtml: boolean;
  quoteSourceBytes: number;
  quoteRemovedNodes: number;
  /** Epoch milliseconds captured immediately before sendEmail. */
  sentAtMs: number;
  sentZone: SentZoneDecision;
}

interface ReplyThreadingOptions {
  inReplyTo?: string;
  headers?: Record<string, string>;
}

/** Converts a normalized sender email into a stable Agent instance id. */
export function getUserAgentId(senderEmail: string): string {
  return encodeURIComponent(normalizeEmailAddress(senderEmail));
}

/** Durable Object-backed email agent with AI response and memory scheduling. */
export class UserAgent extends Agent<Env, UserAgentState> {
  initialState: UserAgentState = { memory: "", versions: [] };
  override observability = undefined;

  private readonly logger = Logger.getInstance();
  private readonly htmlEmailComposer = new HtmlEmailComposer();
  private agentCoordinator?: AgentCoordinator;

  /** Rethrows SDK errors without the default detailed console output. */
  override onError<ConnectionOrError, ErrorValue>(
    connectionOrError: ConnectionOrError,
    error?: ErrorValue
  ): never {
    throw error ?? connectionOrError;
  }

  /** Handles inbound email routed by the Agents SDK. */
  async onEmail(email: AgentEmail): Promise<void> {
    const startTime = Date.now();

    const logContext: InboundLogContext = {
      emailRef: getEmailRefFromHeaders(email.headers),
      senderDomain: getLogSafeDomain(email.from),
    };

    this.logger.info("Inbound email received by UserAgent", {
      ...logContext,
      receivingDomain: getLogSafeDomain(email.to),
      rawSize: email.rawSize,
    });

    let config: AppConfig | undefined;
    let parsedEmail = this.buildEnvelopeEmailData(email);
    let sendAttempted = false;
    let outcome: InboundOutcome = "error";
    let outcomeReason = "unhandled";
    let errorReply: ErrorReplyStatus | undefined;

    try {
      config = createConfig(this.env);
      parsedEmail = this.buildFallbackEmailData(email);
      const rawEmail = await email.getRaw();
      parsedEmail = await this.parseEmail(email, rawEmail);

      const selfLoopReason = this.getSelfLoopSkipReason(parsedEmail, config);

      if (selfLoopReason) {
        this.logger.info("Inbound email skipped by self-loop guard", {
          ...logContext,
          skipReason: selfLoopReason,
        });
        outcome = "skipped";
        outcomeReason = selfLoopReason;

        return;
      }

      const { ignore, reasons, categories, matchedHeaders } = detectAutoReply(parsedEmail);

      if (ignore) {
        // Only fixed category labels and allowlisted header names; `reasons` quotes header values.
        this.logger.info("Ignoring auto-reply or bounce email", {
          ...logContext,
          reasonCount: reasons.length,
          categories,
          matchedHeaders,
        });
        outcome = "skipped";
        outcomeReason = "auto_reply";

        return;
      }

      this.validateEmail(parsedEmail, logContext);
      const thread = this.loadThread(parsedEmail, logContext);
      const emailContext = this.buildEmailContext(parsedEmail) + thread.history;
      const response = await this.getAIResponse(emailContext, config);

      if (!response.shouldRespond || !response.content?.trim()) {
        this.logger.info("Inbound email completed without a reply", {
          ...logContext,
          skipReason: "prime_foo_no_response",
        });
        outcome = "skipped";
        outcomeReason = "prime_foo_no_response";

        return;
      }

      const recipients = resolveReplyRecipients(parsedEmail, config);

      const sentReply = await this.sendReply(
        parsedEmail,
        response.content,
        config,
        recipients,
        logContext,
        () => {
          sendAttempted = true;
        }
      );

      const sentTimeRecorded = await this.recordSentTime(sentReply, logContext);
      await this.recordThread(
        parsedEmail,
        response.content,
        thread,
        sentReply.messageId,
        logContext
      );
      await this.scheduleMemoryUpdate(emailContext, response.content);
      this.logger.info("Inbound email reply accepted", {
        ...logContext,
        toCount: recipients.to.length,
        ccCount: recipients.cc.length,
        outlookThreaded: sentReply.outlookThreaded,
        ...toLoggableQuoteDiagnostics({
          quotedHistoryIncluded: true,
          quotedHtml: sentReply.quotedHtml,
          quoteSourceBytes: sentReply.quoteSourceBytes,
          quoteRemovedNodes: sentReply.quoteRemovedNodes,
        }),
        ...toLoggableSentZoneDiagnostics(sentReply.sentZone),
        sentTimeRecorded,
        ...describeThreadTopic(parsedEmail.headers, parsedEmail.subject),
      });
      outcome = "replied";
      outcomeReason = "reply_sent";
    } catch (error) {
      const failure = this.describeProcessingFailure(error);
      this.logger.error("Email processing failed", {
        ...logContext,
        ...failure.metadata,
        sendAttempted,
      });
      outcome = "error";
      outcomeReason = !config
        ? "config_unavailable"
        : sendAttempted
          ? "reply_send_failed"
          : failure.reason;

      if (sendAttempted || !config) {
        errorReply = "not_attempted";

        return;
      }

      errorReply = await this.handleProcessingError(
        failure.replyText,
        parsedEmail,
        config,
        logContext
      );
    } finally {
      const outcomeFields = {
        ...logContext,
        outcome,
        reason: outcomeReason,
        durationMs: Date.now() - startTime,
      };

      if (errorReply !== undefined) Object.assign(outcomeFields, { errorReply });
      this.logger[outcome === "error" ? "error" : "info"]("Inbound email outcome", outcomeFields);
    }
  }

  /** Describes a caught value without coercing it or letting failed inspection suppress a reply. */
  private describeProcessingFailure<ErrorValue>(error: ErrorValue) {
    const fallback = ERROR_RESPONSE_TEMPLATES[ERROR_RESPONSE_TEMPLATES.length - 1];

    try {
      const reason =
        error instanceof QuotedHistoryError
          ? error.reason
          : error instanceof EmailValidationError
            ? "content_validation_failed"
            : "processing_failed";

      const template = ERROR_RESPONSE_TEMPLATES.find((entry) => entry.match(error)) ?? fallback;

      return {
        reason,
        replyText: template.lines.join("\n"),
        metadata: getSafeErrorMetadata(error),
      };
    } catch {
      return {
        reason: "processing_failed",
        replyText: fallback.lines.join("\n"),
        metadata: { errorName: "UnknownError" },
      };
    }
  }

  /** Runs a durable scheduled memory update after a successful email reply. */
  async runMemoryUpdate(task: MemoryUpdateTask): Promise<void> {
    try {
      const memoryAgent = new MemoryFooAgent(this.env, createConfig(this.env));

      const result = await memoryAgent.updateMemory(
        this.state.memory,
        task.emailContext,
        task.agentReply
      );

      const now = Date.now();

      if (!result.updated || !result.content) {
        this.persistPrunedVersions(now);
        this.logger.info("User memory unchanged");

        return;
      }

      if (result.content.length > MEMORY_MAX_CONTENT_LENGTH) {
        this.persistPrunedVersions(now);
        this.logger.warn("Rejected oversize memory update", {
          contentLength: result.content.length,
        });

        return;
      }

      // Success path: prune for nextVersions only — one setState, no intermediate write.
      const versions = retainMemoryVersions(this.state.versions ?? [], now);
      const previous = this.state.memory;

      const nextVersions =
        previous.trim().length > 0
          ? retainMemoryVersions([...versions, { ts: now, text: previous }], now)
          : versions;

      this.setState({ memory: result.content, versions: nextVersions });
      this.logger.info("User memory updated successfully", {
        contentLength: result.content.length,
      });
    } catch (error) {
      this.logger.error("Memory update failed", getSafeErrorMetadata(error));
      throw new Error("Scheduled memory update failed");
    }
  }

  /**
   * Prunes expired memory versions and persists only when the list changed.
   */
  private persistPrunedVersions(now: number): void {
    const storedVersions = this.state.versions ?? [];
    const versions = retainMemoryVersions(storedVersions, now);

    if (
      versions.length !== storedVersions.length ||
      versions.some((version, index) => version !== storedVersions[index])
    ) {
      this.setState({ memory: this.state.memory, versions });
    }
  }

  /** Parses an AgentEmail into CAF-GPT's internal ParsedEmailData shape. */
  private async parseEmail(email: AgentEmail, rawEmail: Uint8Array): Promise<ParsedEmailData> {
    const parsed = await new PostalMime().parse(rawEmail);
    const headers = this.buildHeaderMap(email.headers);
    const { html } = parsed;
    const text = parsed.text ?? "";
    const from = parsed.from ? [parsed.from] : undefined;
    const fromAddresses = this.extractAddresses(from);
    const sent = parsed.date ? new Date(parsed.date) : undefined;

    return {
      envelopeFrom: normalizeEmailAddress(email.from),
      envelopeTo: normalizeEmailAddress(email.to),
      from: fromAddresses.length === 1 ? fromAddresses[0] : "",
      replyTo: this.extractAddresses(parsed.replyTo),
      replyToPresent: headers["reply-to"] !== undefined,
      to: this.extractAddresses(parsed.to),
      cc: this.extractAddresses(parsed.cc),
      subject: parsed.subject ?? email.headers.get("subject") ?? "",
      headers,
      body: text.trim() ? text : html ? htmlToText(html) : "",
      html,
      messageId: parsed.messageId ?? email.headers.get("message-id") ?? undefined,
      inReplyTo: parsed.inReplyTo ?? email.headers.get("in-reply-to") ?? undefined,
      references: parsed.references ?? email.headers.get("references") ?? undefined,
      date: sent ?? new Date(),
      quoteHeaders: {
        from: formatOutlookMailbox(from)[0] ?? "",
        to: formatOutlookMailbox(parsed.to),
        cc: formatOutlookMailbox(parsed.cc),
        // Only a real Date header; the quote never invents a Sent time.
        sent,
      },
    };
  }

  /** Returns a skip reason when the email is from CAF-GPT itself (or has no sender) to prevent loops. */
  private getSelfLoopSkipReason(
    parsedEmail: ParsedEmailData,
    config: AppConfig
  ): "missing_sender" | "self_sender" | undefined {
    if (!parsedEmail.envelopeFrom) return "missing_sender";

    return this.getSelfAddresses(config).includes(normalizeEmailAddress(parsedEmail.envelopeFrom))
      ? "self_sender"
      : undefined;
  }

  /** Normalizes the configured CAF-GPT sender and monitored addresses. */
  private getSelfAddresses(config: AppConfig): string[] {
    return [config.email.agentFromEmail, ...config.email.monitoredAddresses].map(
      normalizeEmailAddress
    );
  }

  /** Validates inbound content before recipient policy handles reply-all candidates. */
  private validateEmail(parsedEmail: ParsedEmailData, logContext: InboundLogContext): void {
    const contentValidation = validateEmailContent(parsedEmail);

    if (!contentValidation.isValid) {
      this.logger.error("Email content validation failed", {
        ...logContext,
        errorCount: contentValidation.errors.length,
      });
      throw new EmailValidationError("Inbound email content failed validation");
    }

    if (contentValidation.warnings.length > 0) {
      this.logger.warn("Email content warnings", {
        ...logContext,
        warningCount: contentValidation.warnings.length,
      });
    }
  }

  /** Builds full email context string for AI processing. */
  private buildEmailContext(parsedEmail: ParsedEmailData): string {
    return `Subject: ${parsedEmail.subject}
Authenticated-Sender: ${parsedEmail.envelopeFrom}
RFC-From: ${parsedEmail.from}
Envelope-To: ${parsedEmail.envelopeTo}
To: ${parsedEmail.to.join(", ")}${
      parsedEmail.cc && parsedEmail.cc.length > 0 ? `\nCC: ${parsedEmail.cc.join(", ")}` : ""
    }

${parsedEmail.body}`;
  }

  /** Gets the Prime Foo response using the current Agent state memory. */
  private async getAIResponse(emailContext: string, config: AppConfig) {
    this.agentCoordinator ??= await AgentCoordinator.create(this.env, config);

    return this.agentCoordinator.processWithPrimeFoo(emailContext, this.state.memory);
  }

  /** Sends a normal reply through the Agents SDK and Email Service binding. */
  private async sendReply(
    parsedEmail: ParsedEmailData,
    content: string,
    config: AppConfig,
    recipients: ResolvedReplyRecipients,
    logContext: InboundLogContext,
    markSendAttempted: () => void
  ): Promise<SentReply> {
    // Answer + signature, then the Outlook-style quote of the inbound email (carrying its chain).
    // Built before markSendAttempted so a failure still gets the funny error reply.
    const sentZone = this.resolveQuotedSentZone(parsedEmail, config, logContext);
    const quoted = buildQuotedHistory(parsedEmail, sentZone.zone);

    if (!quoted.ok) {
      this.logger.error("Quoted history build failed", {
        ...logContext,
        ...toLoggableQuoteDiagnostics({
          quotedHistoryIncluded: false,
          quoteFailureReason: quoted.reason,
        }),
      });
      throw new QuotedHistoryError(quoted.reason);
    }

    const replyText = htmlToText(content);
    const fullTextContent = `${replyText || content.trim()}\n\n${quoted.quote.text}`;
    const htmlContent = this.htmlEmailComposer.composeHtmlReply(content.trim(), quoted.quote.html);
    const subject = normalizeReplySubject(parsedEmail.subject);
    const threadingOptions = this.buildThreadingOptions(parsedEmail);

    const outlookHeaders = buildOutlookThreadHeaders(
      parsedEmail.headers,
      parsedEmail.subject,
      Date.now()
    );

    const replyFromAddress = this.resolveReplyFromAddress(parsedEmail, config);

    markSendAttempted();

    const emailOptions = {
      binding: this.env.EMAIL,
      to: recipients.to,
      from: { email: replyFromAddress, name: "CAF-GPT" },
      replyTo: replyFromAddress,
      subject,
      text: fullTextContent,
      html: htmlContent,
      inReplyTo: threadingOptions.inReplyTo,
      headers: { ...threadingOptions.headers, ...outlookHeaders },
    };

    if (recipients.cc.length > 0) {
      Object.assign(emailOptions, { cc: recipients.cc });
    }

    const sentAtMs = Date.now();
    const result = await this.sendEmail(emailOptions);

    return {
      messageId: result?.messageId,
      sentAtMs,
      sentZone,
      outlookThreaded: outlookHeaders["Thread-Index"] !== undefined,
      quotedHtml: quoted.quote.quotedHtml,
      quoteSourceBytes: quoted.quote.sourceBytes,
      quoteRemovedNodes: quoted.quote.removedNodes,
    };
  }

  /**
   * Decides the quoted Sent: zone. A quoted CAF-GPT Sent: line that cannot be parsed or matched
   * (or a storage failure) is logged at error level with a fixed reason, but never blocks the
   * reply: it goes out with the saved offset or America/Edmonton.
   */
  private resolveQuotedSentZone(
    parsedEmail: ParsedEmailData,
    config: AppConfig,
    logContext: InboundLogContext
  ): SentZoneDecision {
    const selfAddresses = this.getSelfAddresses(config);
    let decision: SentZoneDecision;

    try {
      decision = resolveSentZone(this.sql.bind(this), parsedEmail, selfAddresses, Date.now());
    } catch (error) {
      decision = {
        zone: { timeZone: OUTLOOK_SENT_TIME_ZONE },
        source: "default",
        lineFound: false,
        reason: "quoted_sent_storage_failed",
      };
      this.logger.error("Quoted Sent time zone storage failed", {
        ...logContext,
        ...getSafeErrorMetadata(error),
      });
    }

    if (decision.reason) {
      this.logger.error("Quoted Sent time zone not learned", {
        ...logContext,
        ...toLoggableSentZoneDiagnostics(decision),
      });
    }

    return decision;
  }

  /**
   * Stores the reply's real UTC send time (and a newly learned offset) for the user's next reply.
   * The daily prune schedule is ensured first so retention holds. Never fails the reply.
   * @returns True when the send time was stored under the reply's Message-ID
   */
  private async recordSentTime(
    sentReply: SentReply,
    logContext: InboundLogContext
  ): Promise<boolean> {
    try {
      await this.scheduleEvery(THREAD_HISTORY_PRUNE_INTERVAL_SECONDS, "runThreadHistoryPrune");
      const now = Date.now();
      const sql = this.sql.bind(this);

      if (
        sentReply.sentZone.source === "learned" &&
        sentReply.sentZone.offsetMinutes !== undefined
      ) {
        saveSentOffset(sql, sentReply.sentZone.offsetMinutes, now);
      }

      return recordReplySentTime(sql, sentReply.messageId, sentReply.sentAtMs, now);
    } catch (error) {
      this.logger.warn("Reply send time save failed", {
        ...logContext,
        ...getSafeErrorMetadata(error),
      });

      return false;
    }
  }

  /** Loads stored prior turns for the thread this email continues; storage failure yields none. */
  private loadThread(parsedEmail: ParsedEmailData, logContext: InboundLogContext): ThreadLookup {
    try {
      return loadThreadHistory(this.sql.bind(this), parsedEmail, Date.now());
    } catch (error) {
      this.logger.warn("Thread history load failed", {
        ...logContext,
        ...getSafeErrorMetadata(error),
      });

      return { history: "" };
    }
  }

  /**
   * Stores the answered inbound email and our reply as the thread's newest turn. The daily prune
   * schedule (idempotent) is ensured first, so nothing is stored without one and retention holds
   * even if the user never writes again. Never fails the reply.
   */
  private async recordThread(
    parsedEmail: ParsedEmailData,
    replyContent: string,
    thread: ThreadLookup,
    outboundMessageId: string | undefined,
    logContext: InboundLogContext
  ): Promise<void> {
    try {
      await this.scheduleEvery(THREAD_HISTORY_PRUNE_INTERVAL_SECONDS, "runThreadHistoryPrune");
      const replyBlock = `\n\n________________________________\nFrom: CAF-GPT\n\n${htmlToText(replyContent) || replyContent.trim()}`;
      recordThreadTurn(
        this.sql.bind(this),
        this.ctx.storage,
        parsedEmail,
        // Each side gets half the block cap so a long answer cannot push out the inbound email.
        replyBlock.slice(0, THREAD_HISTORY_MAX_CHARS / 2) +
          formatQuotedContent(parsedEmail).slice(0, THREAD_HISTORY_MAX_CHARS / 2),
        thread.threadId,
        outboundMessageId,
        Date.now()
      );
    } catch (error) {
      this.logger.warn("Thread history save failed", {
        ...logContext,
        ...getSafeErrorMetadata(error),
      });
    }
  }

  /** Scheduled: prunes expired thread history and send times; cancels itself once none remain. */
  async runThreadHistoryPrune(_payload: undefined, schedule?: { id: string }): Promise<void> {
    const now = Date.now();

    const remaining =
      pruneThreadHistory(this.sql.bind(this), now) + pruneSentTimes(this.sql.bind(this), now);

    if (remaining === 0 && schedule) {
      await this.cancelSchedule(schedule.id);
    }
  }

  /** Schedules a durable memory update after the user-visible reply succeeds. */
  private async scheduleMemoryUpdate(emailContext: string, agentReply: string): Promise<void> {
    try {
      await this.schedule<MemoryUpdateTask>(
        1,
        "runMemoryUpdate",
        { emailContext, agentReply },
        { retry: { maxAttempts: 3 }, idempotent: true }
      );
    } catch (error) {
      this.logger.error("Failed to schedule memory update", getSafeErrorMetadata(error));
    }
  }

  /** Attempts one sender-only structured error reply, swallows every reply failure, and reports the result. */
  private async handleProcessingError(
    replyText: string,
    parsedEmail: ParsedEmailData,
    config: AppConfig,
    logContext: InboundLogContext
  ): Promise<ErrorReplyStatus> {
    const envelopeSender = normalizeEmailAddress(parsedEmail.envelopeFrom);

    if (!isAuthorizedEmailAddress(envelopeSender, config.authorization)) {
      this.logger.warn(
        "Skipping error reply to unauthorized or malformed envelope sender",
        logContext
      );

      return "skipped_unauthorized";
    }

    try {
      const threadingOptions = this.buildThreadingOptions(parsedEmail);
      const replyFromAddress = this.resolveReplyFromAddress(parsedEmail, config);
      await this.sendEmail({
        binding: this.env.EMAIL,
        to: envelopeSender,
        from: { email: replyFromAddress, name: "CAF-GPT" },
        replyTo: replyFromAddress,
        subject: "Error Processing Email",
        text: replyText,
        inReplyTo: threadingOptions.inReplyTo,
        headers: threadingOptions.headers,
      });
      this.logger.info("Sender-only error reply sent", logContext);

      return "sent";
    } catch (replyError) {
      this.logger.error("Failed to send error reply", {
        ...logContext,
        ...this.describeProcessingFailure(replyError).metadata,
      });

      return "failed";
    }
  }

  /** Resolves the sender identity for replies from the inbound monitored recipient. */
  private resolveReplyFromAddress(parsedEmail: ParsedEmailData, config: AppConfig): string {
    const inboundRecipient = normalizeEmailAddress(parsedEmail.envelopeTo);

    return config.email.monitoredAddresses.some(
      (address) => normalizeEmailAddress(address) === inboundRecipient
    )
      ? inboundRecipient
      : normalizeEmailAddress(config.email.agentFromEmail);
  }

  /** Builds reply threading from prior valid IDs and the original Message-ID. */
  private buildThreadingOptions(parsedEmail: ParsedEmailData): ReplyThreadingOptions {
    const { messageId } = parsedEmail;

    if (!messageId || !isValidMessageId(messageId)) return {};

    const inboundReferences = parseMessageIdList(parsedEmail.references);
    const fallbackIds = inboundReferences.length ? [] : parseMessageIdList(parsedEmail.inReplyTo);
    const priorIds = fallbackIds.length === 1 ? fallbackIds : inboundReferences;

    const chain = [...new Set(priorIds.filter((id) => id !== messageId)), messageId];

    // Keep a suffix, stopping at the first ID that would overrun the header limit.
    let start = chain.length - 1;
    let length = messageId.length;

    while (start > 0 && length + chain[start - 1].length + 1 <= REFERENCES_MAX_LENGTH) {
      length += chain[--start].length + 1;
    }

    return { inReplyTo: messageId, headers: { References: chain.slice(start).join(" ") } };
  }

  /** Extracts normalized mailbox addresses from parsed MIME address groups. */
  private extractAddresses(addresses: Address[] = []): string[] {
    return addresses.flatMap((entry) =>
      entry.group
        ? entry.group.map((mailbox) => normalizeEmailAddress(mailbox.address))
        : [normalizeEmailAddress(entry.address)]
    );
  }

  /** Builds minimal envelope-only metadata before untrusted MIME parsing. */
  private buildEnvelopeEmailData(email: AgentEmail): ParsedEmailData {
    const envelopeFrom = normalizeEmailAddress(email.from);
    const envelopeTo = normalizeEmailAddress(email.to);

    return {
      envelopeFrom,
      envelopeTo,
      from: envelopeFrom,
      replyTo: [],
      replyToPresent: false,
      to: envelopeTo ? [envelopeTo] : [],
      cc: [],
      subject: "",
      body: "",
      date: new Date(),
    };
  }

  /** Adds available envelope headers to fallback metadata before raw MIME parsing. */
  private buildFallbackEmailData(email: AgentEmail): ParsedEmailData {
    const headers = this.buildHeaderMap(email.headers);

    return {
      ...this.buildEnvelopeEmailData(email),
      headers,
      messageId: headers["message-id"],
      inReplyTo: headers["in-reply-to"],
      references: headers.references,
    };
  }

  /** Builds a normalized header map with lowercase keys. */
  private buildHeaderMap(headers: Headers) {
    const normalized: Record<string, string> = {};

    headers.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      normalized[lowerKey] = normalized[lowerKey] ? `${normalized[lowerKey]}, ${value}` : value;
    });

    return normalized;
  }
}
