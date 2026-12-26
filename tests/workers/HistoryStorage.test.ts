/**
 * tests/workers/HistoryStorage.test.ts
 * Exercises sender database upgrades and retention on the Workers SQLite runtime.
 * Top-level declarations: existing-sender retention test.
 */
import { expect, it, vi } from "vitest";
import { loadSavedSentOffset, pruneSentTimes } from "../../src/agents/utils/SentTimeZone";
import {
  loadThreadHistory,
  pruneThreadHistory,
  THREAD_HISTORY_RETENTION_MS,
} from "../../src/agents/utils/ThreadHistory";
import { createMockParsedEmail } from "../mocks/email";
import { runAsUser } from "./fixtures";

it("indexes existing sender tables, prunes on read and counts survivors only for daily cleanup", async () => {
  await runAsUser("history-test@forces.gc.ca", async (agent) => {
    const sql = agent.sql.bind(agent);
    const now = Date.now();
    const cutoff = now - THREAD_HISTORY_RETENTION_MS;

    void sql`CREATE TABLE cafgpt_thread_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL, block TEXT NOT NULL)`;
    void sql`CREATE TABLE cafgpt_thread_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL)`;
    void sql`CREATE TABLE cafgpt_reply_sent_times (message_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`;
    void sql`CREATE TABLE cafgpt_sent_offset (id INTEGER PRIMARY KEY CHECK (id = 1), offset_minutes INTEGER NOT NULL, updated_at INTEGER NOT NULL)`;
    void sql`INSERT INTO cafgpt_thread_turns(thread_id,created_at,block) VALUES ('t',${cutoff - 1},'old'),('t',${cutoff},'first'),('t',${cutoff},'second')`;
    void sql`INSERT INTO cafgpt_thread_messages VALUES ('<old@example.org>','t',${cutoff - 1}),('<keep@example.org>','t',${cutoff})`;
    void sql`INSERT INTO cafgpt_reply_sent_times VALUES ('old',1,${cutoff - 1}),('keep',2,${cutoff})`;
    void sql`INSERT INTO cafgpt_sent_offset VALUES (1,-420,${cutoff})`;

    const calls = vi.spyOn(agent, "sql");
    const read = agent.sql.bind(agent);
    const email = createMockParsedEmail({ inReplyTo: "<keep@example.org>" });
    expect(loadThreadHistory(read, email, now)).toEqual({ threadId: "t", history: "secondfirst" });
    expect(loadSavedSentOffset(read, now)).toBe(-420);
    expect(calls.mock.calls.some(([query]) => /COUNT\s*\(/i.test(query.join("")))).toBe(false);
    calls.mockRestore();
    expect(sql`SELECT message_id FROM cafgpt_thread_messages`).toEqual([
      { message_id: "<keep@example.org>" },
    ]);
    expect(sql`SELECT message_id FROM cafgpt_reply_sent_times`).toEqual([{ message_id: "keep" }]);
    expect(
      sql`SELECT name FROM sqlite_master WHERE type='index' AND name IN ('turn_by_thread','turn_age','alias_age','reply_age')`
    ).toHaveLength(4);
    expect(pruneThreadHistory(sql, now)).toBe(2);
    expect(pruneSentTimes(sql, now)).toBe(2);
    expect(pruneThreadHistory(sql, now + 1)).toBe(0);
    expect(pruneSentTimes(sql, now + 1)).toBe(0);
  });
});
