/**
 * tests/workers/fixtures.ts — Workers runtime fixtures for routing, raw MIME and replies.
 * - runAsUser / getEmailBinding: Run inside a sender DO and access its Email Service.
 * - AgentEmailOptions / MockAgentEmail: Inbound MIME and SMTP envelope fixtures.
 * - createAgentEmail / buildRawEmail / createRoutingMessage: Build inbound fixtures.
 * - createMockSchedule / mockSuccessfulSchedule: Model a delayed Agents SDK schedule.
 * - mockPrimeFoo / mockBindingSend / mockSuccessfulReply: Stub successful replies.
 * - UserAgentSchedule: The resolved Agents SDK schedule type.
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { AgentEmail } from "agents/email";
import { vi, type Mock } from "vitest";
import { AgentCoordinator } from "../../src/agents/AgentCoordinator";
import { getUserAgentId, type UserAgent } from "../../src/agents/UserAgent";

/** Runs a test callback inside the Durable Object identified by its envelope sender. */
export function runAsUser<T>(senderEmail: string, action: (instance: UserAgent) => Promise<T>) {
  return runInDurableObject(
    env.UserAgent.get(env.UserAgent.idFromName(getUserAgentId(senderEmail))),
    action
  );
}

/** Gets the structured Email Service binding held by a UserAgent instance. */
export function getEmailBinding(instance: UserAgent): Env["EMAIL"] {
  // SAFETY: The Agents SDK stores the configured Worker bindings on its protected env field.
  const runtimeAccess = instance as UserAgent & { env: Env };

  return runtimeAccess.env.EMAIL;
}

type UserAgentSchedule = Awaited<ReturnType<UserAgent["schedule"]>>;

type MockAgentEmail = Omit<AgentEmail, "getRaw" | "setReject" | "forward" | "reply"> & {
  getRaw: Mock<AgentEmail["getRaw"]>;
  setReject: Mock<AgentEmail["setReject"]>;
  forward: Mock<AgentEmail["forward"]>;
  reply: Mock<AgentEmail["reply"]>;
};

export interface AgentEmailOptions {
  envelopeFrom: string;
  envelopeTo: string;
  from: string;
  replyTo?: string[];
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /** Date header; defaults to a fixed date, null omits it. */
  date?: string | null;
  html?: string;
  messageId?: string;
  headers?: Record<string, string>;
  rawFailure?: Error;
}

/** Replaces Prime Foo processing through the coordinator's public method contract. */
export function mockPrimeFoo(implementation: AgentCoordinator["processWithPrimeFoo"]) {
  return vi
    .spyOn(AgentCoordinator.prototype, "processWithPrimeFoo")
    .mockImplementation(implementation);
}

/** Creates a faithful delayed schedule result for the Agents SDK schedule contract. */
export function createMockSchedule(id: string): UserAgentSchedule {
  return {
    id,
    callback: "runMemoryUpdate",
    payload: "",
    type: "delayed",
    time: 1,
    delayInSeconds: 1,
  };
}

/** Replaces durable scheduling with a successful delayed schedule fixture. */
export function mockSuccessfulSchedule(instance: UserAgent, id: string) {
  const schedule = vi.spyOn(instance, "schedule");
  // SAFETY: Vitest erases the generic schedule result to never; this fixture implements the
  // complete delayed Schedule shape returned by the Agents SDK.
  schedule.mockResolvedValue(createMockSchedule(id) as never);

  return schedule;
}

/** Builds a mock AgentEmail with configurable RFC and envelope recipients. */
export function createAgentEmail(
  sender: string,
  fields: Partial<AgentEmailOptions> = {}
): MockAgentEmail {
  const options: AgentEmailOptions = {
    envelopeFrom: sender,
    envelopeTo: "agent@caf-gpt.com",
    from: sender,
    to: ["agent@caf-gpt.com"],
    subject: "Question",
    body: "Body",
    ...fields,
  };

  const raw = buildRawEmail(options);

  const headers = new Headers({
    from: options.from,
    to: options.to.join(", "),
    subject: options.subject,
  });

  if (options.replyTo?.length) headers.set("reply-to", options.replyTo.join(", "));

  if (options.cc?.length) headers.set("cc", options.cc.join(", "));

  if (options.bcc?.length) headers.set("bcc", options.bcc.join(", "));

  if (options.messageId) headers.set("message-id", options.messageId);

  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);

  return {
    from: options.envelopeFrom,
    to: options.envelopeTo,
    headers,
    rawSize: raw.length,
    getRaw: options.rawFailure
      ? vi.fn<AgentEmail["getRaw"]>().mockRejectedValue(options.rawFailure)
      : vi.fn<AgentEmail["getRaw"]>(async () => new TextEncoder().encode(raw)),
    setReject: vi.fn<AgentEmail["setReject"]>(),
    forward: vi.fn<AgentEmail["forward"]>(),
    reply: vi.fn<AgentEmail["reply"]>().mockResolvedValue({ messageId: "mock-reply" }),
  };
}

/** Builds a mock top-level Email Worker message. */
export function createRoutingMessage(
  from: string,
  headers?: Record<string, string>,
  canBeForwarded = true
) {
  return {
    from,
    to: "agent@caf-gpt.com",
    headers: new Headers(headers),
    raw: new ReadableStream<Uint8Array>(),
    rawSize: 0,
    canBeForwarded,
    setReject: vi.fn<ForwardableEmailMessage["setReject"]>(),
    forward: vi.fn<ForwardableEmailMessage["forward"]>(),
    reply: vi.fn<(reply: EmailMessage | EmailReplyMessageBuilder) => Promise<EmailSendResult>>(),
  } satisfies ForwardableEmailMessage;
}

/** Builds raw MIME fixtures; Bcc is present only to prove it is never propagated. */
function buildRawEmail(options: AgentEmailOptions): string {
  const headers = [
    `From: ${options.from}`,
    ...(options.replyTo?.length ? [`Reply-To: ${options.replyTo.join(", ")}`] : []),
    `To: ${options.to.join(", ")}`,
    ...(options.cc?.length ? [`Cc: ${options.cc.join(", ")}`] : []),
    ...(options.bcc?.length ? [`Bcc: ${options.bcc.join(", ")}`] : []),
    `Subject: ${options.subject}`,
    ...(options.messageId ? [`Message-ID: ${options.messageId}`] : []),
    ...(options.date === null
      ? []
      : [`Date: ${options.date ?? "Wed, 28 Oct 2026 17:29:00 +0000"}`]),
    ...Object.entries(options.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
  ];

  if (options.html) {
    return [
      ...headers,
      'Content-Type: multipart/alternative; boundary="caf-gpt-test"',
      "",
      "--caf-gpt-test",
      "Content-Type: text/plain; charset=utf-8",
      "",
      options.body,
      "--caf-gpt-test",
      "Content-Type: text/html; charset=utf-8",
      "",
      options.html,
      "--caf-gpt-test--",
    ].join("\r\n");
  }

  return `${[...headers, "Content-Type: text/plain; charset=utf-8"].join("\r\n")}\r\n\r\n${options.body}`;
}

/** Mocks Email Service success and exposes the delivered messages via the spy. */
export function mockBindingSend(instance: UserAgent, messageId = "structured-reply") {
  return vi.spyOn(getEmailBinding(instance), "send").mockResolvedValue({ messageId });
}

/** Mocks the response, send, and delayed memory schedule for normal reply tests. */
export function mockSuccessfulReply(instance: UserAgent, content = "Response", id?: string) {
  mockPrimeFoo(vi.fn(async () => ({ shouldRespond: true, content })));
  mockSuccessfulSchedule(instance, "schedule-1");

  return mockBindingSend(instance, id);
}
