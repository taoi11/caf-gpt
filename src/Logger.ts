/**
 * src/Logger.ts
 *
 * Structured console logger; Cloudflare Workers adds timestamps and indexes object fields.
 *
 * Top-level declarations:
 * - Logger: Singleton logger using native console - Workers handles timestamps and structured logging
 * - getSafeErrorMetadata: Extracts only content-free error classification
 */

import { z } from "zod";
import { toLoggableErrorCode, toLoggableErrorName } from "./email/utils/LogRedaction";

const ErrorMetadataDetailsSchema = z.object({
  code: z.string().optional().catch(undefined),
  recoverable: z.boolean().optional().catch(undefined),
});

export interface SafeErrorMetadata {
  errorName: string;
  errorCode?: string;
  recoverable?: boolean;
}

/** Pass plain objects: Workers indexes their fields, unlike opaque JSON strings. */
export class Logger {
  private static instance: Logger;

  private constructor() {}

  static getInstance(): Logger {
    return (Logger.instance ??= new Logger());
  }

  info<Context extends object>(message: string, context?: Context): void {
    console.log({ message, level: "info", ...context });
  }

  warn<Context extends object>(message: string, context?: Context): void {
    console.warn({ message, level: "warn", ...context });
  }

  error<Context extends object>(message: string, context?: Context): void {
    console.error({ message, level: "error", ...context });
  }

  debug<Context extends object>(message: string, context?: Context): void {
    console.debug({ message, level: "debug", ...context });
  }

  performance<Context extends object>(
    operation: string,
    startTime: number,
    context?: Context
  ): void {
    const processingTime = Date.now() - startTime;
    console.log({
      message: `Performance: ${operation} completed in ${processingTime}ms`,
      level: "info",
      ...context,
      processingTime,
      operation,
    });
  }
}

/** Classifies errors by allowlisted names and codes; third parties may put private content there. */
export function getSafeErrorMetadata<ErrorValue>(error: ErrorValue): SafeErrorMetadata {
  if (!(error instanceof Error)) return { errorName: "UnknownError" };
  const { code, recoverable } = ErrorMetadataDetailsSchema.parse(error);

  return {
    errorName: toLoggableErrorName(error.name),
    ...(code !== undefined && { errorCode: toLoggableErrorCode(code) }),
    ...(recoverable !== undefined && { recoverable }),
  };
}
