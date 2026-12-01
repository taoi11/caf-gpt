/**
 * tests/unit/IndexedPolicyAgents.test.ts
 * DOAD and QR&O configuration, bounded document reads, and QR&O manifest contracts.
 * - mockReads: Script the model's reads and final submission
 */

import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DoadFooAgent } from "../../src/agents/sub-agents/DoadFooAgent";
import { QroFooAgent } from "../../src/agents/sub-agents/QroFooAgent";
import { parseManifestTable } from "../../src/agents/utils/ManifestParser";
import { createConfig } from "../../src/config";
import { DocumentRetriever } from "../../src/storage/DocumentRetriever";
import { createMockEnv } from "../mocks";
import { MockFetcher, MockR2Bucket } from "../mocks/cloudflare";

type ExecuteRead = (input: { file: string }) => Promise<{ ok: boolean; content: string }>;

interface ReadOptions {
  system: string;
  prompt: string;
  tools: {
    read_file: { execute: ExecuteRead };
    submit_answer: {
      execute: (input: { answer: string; sources: string[] }) => Promise<{ ok: boolean }>;
    };
  };
}

const generateText = vi.fn();

const directModelCall = vi
  .fn()
  .mockRejectedValue(new Error("Model called outside the fake generateText"));

const model = new MockLanguageModelV3({ doGenerate: directModelCall });

const question = "Test question";

const domains = [
  {
    category: "doad",
    agentClass: DoadFooAgent,
    indexTitle: "DOAD Index",
    indexVariable: "doad_table",
    ids: ["5019-0", "5031-1", "7023-1"],
    titles: [
      "Conduct and Performance Deficiency",
      "Canadian Forces Grievance Board",
      "Relocation Benefits",
    ],
    missingId: "9999-9",
    secondInvalidId: "8888-8",
    thirdInvalidId: "7777-7",
    firstBody: "Conduct and Performance",
    firstTag: "DOAD_5019-0",
    firstAnswer: "According to DOAD 5019-0, conduct deficiencies are addressed by policy.",
    firstSnippet: "DOAD 5019-0",
    threeSnippet: "three DOADs",
    correction: "Corrected answer",
    promptQuestion: "What is the test policy?",
    promptIdSnippet: "5019-0",
  },
  {
    category: "qro",
    agentClass: QroFooAgent,
    indexTitle: "QR&O Index",
    indexVariable: "qro_index",
    ids: [
      "vol-1-administration/ch-16-leave.md",
      "vol-1-administration/ch-19-grievances.md",
      "vol-2-discipline/ch-107-conduct.md",
    ],
    titles: ["Leave Regulations", "Grievance Procedures", "Service Conduct"],
    missingId: "vol-99-missing/ch-999-missing.md",
    secondInvalidId: "vol-88-missing/ch-888-missing.md",
    thirdInvalidId: "vol-77-missing/ch-777-missing.md",
    firstBody: "Annual Leave",
    firstTag: "QRO_chapter_ch-16-leave",
    firstAnswer: "QR&O Chapter 16 prescribes annual leave entitlements.",
    firstSnippet: "annual leave",
    threeSnippet: "three chapters",
    correction: "Corrected QR&O answer",
    promptQuestion: "Can I get special leave?",
    promptIdSnippet: "ch-16-leave",
  },
] as const;

/** Script a model answer after its requested read_file calls. */
function mockReads(ids: readonly string[], text = "Answer") {
  generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
    const sources: string[] = [];

    for (const file of ids) {
      if ((await tools.read_file.execute({ file })).ok) sources.push(file);
    }

    await tools.submit_answer.execute({ answer: text, sources });

    return {};
  });
}

describe.each(domains)("$category indexed research", (domain) => {
  const {
    category,
    agentClass: Agent,
    ids: [first, second, third],
    missingId,
  } = domain;

  const indexKey = `${category}/index_v2.md`;
  const pathFor = (id: string) => (category === "qro" ? id : `${id}.md`);
  let agent: DoadFooAgent | QroFooAgent;
  let bucket: MockR2Bucket;

  beforeEach(() => {
    generateText.mockReset();
    DocumentRetriever.clearCache();
    bucket = new MockR2Bucket();
    const assets = new MockFetcher();
    const env = Object.assign(createMockEnv(), { R2_BUCKET: bucket, ASSETS: assets });
    const rows = domain.ids.map((id, i) => `| ${id} | ${domain.titles[i]} | ${pathFor(id)} |`);

    if (category === "doad") rows.push("| 6000-1 | Indexed but unavailable | 6000-1.md |");
    bucket.seed(
      indexKey,
      `# ${domain.indexTitle}
| Id | Title | File |
|---|---|---|
${rows.join("\n")}`
    );
    assets.setPrompt(
      `${category}_foo_tool_reader`,
      `Read from: {${domain.indexVariable}}
Query: {user_input}`
    );
    bucket.seed(`${category}/${pathFor(first)}`, domain.firstBody);
    bucket.seed(`${category}/${pathFor(second)}`, domain.titles[1]);
    bucket.seed(`${category}/${pathFor(third)}`, domain.titles[2]);
    agent = new Agent(env, createConfig(env), {
      createModel: () => model,
      generateText,
    });
  });

  it("answers after one valid read", async () => {
    mockReads([first], domain.firstAnswer);

    expect(await agent.research({ question })).toContain(domain.firstSnippet);
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(directModelCall).not.toHaveBeenCalled();
  });

  it("allows up to three successful reads", async () => {
    mockReads(domain.ids, `Answer based on ${domain.threeSnippet}`);

    expect(await agent.research({ question })).toContain(domain.threeSnippet);
    expect(generateText).toHaveBeenCalledTimes(1);
  });

  it("includes the index and question in the model call", async () => {
    mockReads([first]);
    await agent.research({ question: domain.promptQuestion });
    const [[call]] = generateText.mock.calls;
    expect(call.system).toContain(domain.indexTitle);
    expect(call.system).toContain(domain.promptIdSnippet);
    expect(call.prompt).toContain(domain.promptQuestion);
  });

  it("wraps its document in domain-specific tags", async () => {
    let content = "";
    generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
      ({ content } = await tools.read_file.execute({ file: first }));

      await tools.submit_answer.execute({ answer: "Answer", sources: [first] });

      return {};
    });

    await agent.research({ question });
    expect(content).toContain(`<${domain.firstTag}>`);
    expect(content).toContain(`</${domain.firstTag}>`);
    expect(content).toContain(domain.firstBody);
  });

  it("keeps existing document delimiters and uses exact IDs independently of them", async () => {
    const nestedIds =
      category === "qro" ? ["archive/ch-16.md", "current/ch-16.md"] : ["archive/101"];

    bucket.seed(indexKey, nestedIds.map((id) => `| ${id} | Policy | ${pathFor(id)} |`).join("\n"));

    for (const id of nestedIds) bucket.seed(`${category}/${pathFor(id)}`, `Body for ${id}`);

    const tags: string[] = [];
    generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
      for (const file of nestedIds) {
        const { content } = await tools.read_file.execute({ file });
        tags.push(content.split("\n")[0]);
      }

      await tools.submit_answer.execute({ answer: "Answer", sources: nestedIds });

      return {};
    });

    await expect(agent.research({ question })).resolves.toBe("Answer");
    expect(tags).toEqual(
      category === "qro" ? ["<QRO_chapter_ch-16>", "<QRO_chapter_ch-16>"] : ["<DOAD_archive/101>"]
    );
  });

  it("allows two invalid reads followed by a correction", async () => {
    const invalidId = category === "qro" ? first.replace(/\.md$/, "") : domain.secondInvalidId;
    mockReads([missingId, invalidId, first], domain.correction);

    expect(await agent.research({ question })).toBe(domain.correction);
  });

  it("fails on the third invalid read", async () => {
    mockReads(
      [missingId, domain.secondInvalidId, domain.thirdInvalidId, first],
      "Should not be trusted"
    );

    await expect(agent.research({ question })).rejects.toThrow("correction budget exhausted");
  });

  it.each([
    [
      "repeated calls",
      [
        first,
        first,
        first,
        category === "doad" ? missingId : second,
        category === "doad" ? domain.secondInvalidId : second,
        category === "doad" ? first : third,
      ],
    ],
    ["three distinct documents and further reads", [...domain.ids, ...domain.ids]],
  ] as const)("rejects more than five attempts: %s", async (_scenario, files) => {
    mockReads(files);

    await expect(agent.research({ question })).rejects.toThrow("total call limit exceeded");
  });

  it("rejects answers without a successful read", async () => {
    mockReads([]);

    await expect(agent.research({ question })).rejects.toThrow("did not successfully read");
  });

  it("rejects empty questions before calling the model", async () => {
    await expect(agent.research({ question: "" })).rejects.toThrow("Empty research question");
    expect(generateText).not.toHaveBeenCalled();
  });

  it("fails before calling the model when the index is missing", async () => {
    await bucket.delete(indexKey);

    await expect(agent.research({ question })).rejects.toThrow("Document not found");
    expect(generateText).not.toHaveBeenCalled();
  });

  it("fails when an indexed document cannot be retrieved", async () => {
    bucket.seed(
      indexKey,
      `| ${missingId} | Missing | ${pathFor(missingId)} |
| ${first} | ${domain.titles[0]} | ${pathFor(first)} |`
    );
    mockReads([missingId, first], "Recovered after missing document");

    await expect(agent.research({ question })).rejects.toThrow("Document not found");
  });

  if (category !== "doad") return;

  it("caps concurrent successful reads at three", async () => {
    let reads: Awaited<ReturnType<ExecuteRead>>[] = [];
    generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
      reads = await Promise.all(
        [...domain.ids, first].map((file) => tools.read_file.execute({ file }))
      );

      await tools.submit_answer.execute({
        answer: "Answer based on bounded concurrent reads",
        sources: [...domain.ids],
      });

      return {};
    });

    expect(await agent.research({ question })).toContain("bounded concurrent reads");
    expect(reads.filter(({ ok }) => ok)).toHaveLength(3);
    expect(reads.filter(({ ok }) => !ok)).toHaveLength(1);
  });

  it("rejects concurrent reads including an unavailable indexed document", async () => {
    generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
      await Promise.all(["6000-1", ...domain.ids].map((file) => tools.read_file.execute({ file })));

      return { text: "Answer after a failed read" };
    });

    await expect(agent.research({ question })).rejects.toThrow("Document not found");
  });

  it("rejects the answer when the SDK reports an invalid tool input", async () => {
    generateText.mockImplementationOnce(async ({ tools }: ReadOptions) => {
      await tools.read_file.execute({ file: first });

      return { text: "Should not be trusted", steps: [{ content: [{ type: "tool-error" }] }] };
    });

    await expect(agent.research({ question })).rejects.toThrow("research tool input was invalid");
  });
});

describe("QR&O manifest parsing", () => {
  it("should allow files from the current 3-column table index", () => {
    const manifest = parseManifestTable(`| Id | Title | File |
|---|---|---|
| vol-1-administration/ch-16-leave.md | Leave Regulations | vol-1-administration/ch-16-leave.md |
| vol-1-administration/ch-19-grievances.md | Grievance Procedures | vol-1-administration/ch-19-grievances.md |
| vol-2-discipline/ch-107-conduct.md | Service Conduct | vol-2-discipline/ch-107-conduct.md |`);

    expect(manifest.size).toBe(3);
    expect(manifest.get("vol-1-administration/ch-16-leave.md")).toBe(
      "vol-1-administration/ch-16-leave.md"
    );
    expect(manifest.get("vol-1-administration/ch-19-grievances.md")).toBe(
      "vol-1-administration/ch-19-grievances.md"
    );
    expect(manifest.get("vol-2-discipline/ch-107-conduct.md")).toBe(
      "vol-2-discipline/ch-107-conduct.md"
    );
  });

  it("should reject prose mentions, non-table lines, and unsafe index rows", () => {
    const manifest = parseManifestTable(`# QR&O Index
For background, read vol-9-misleading/ch-99-not-an-entry.md before continuing.
- This description mentions vol-8-misleading/ch-88-not-an-entry.md in prose.
| Id | Title | File |
|---|---|---|
| vol-1-administration/ch-16-leave.md | Safe entry | vol-1-administration/ch-16-leave.md |
| /absolute/ch-1.md | Absolute path | /absolute/ch-1.md |
| vol-1//ch-2.md | Empty segment | vol-1//ch-2.md |
| ./vol-1/ch-3.md | Leading dot segment | ./vol-1/ch-3.md |
| vol-1/./ch-4.md | Dot segment | vol-1/./ch-4.md |
| vol-1/../ch-5.md | Traversal | vol-1/../ch-5.md |
| ../ch-6.md | Leading traversal | ../ch-6.md |
| vol-1\\\\ch-7.md | Backslash path | vol-1\\\\ch-7.md |
| Bad-Only | Two column row |
`);

    expect([...manifest.keys()]).toEqual(["vol-1-administration/ch-16-leave.md"]);
  });
});
