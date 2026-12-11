/**
 * tests/unit/HtmlToText.test.ts
 *
 * Verifies HTML-to-text formatting and isolation across repeated conversions.
 */

import { describe, expect, it } from "vitest";
import { htmlToText } from "../../src/email/utils/HtmlToText";

describe("htmlToText", () => {
  it.each([
    [
      "English Outlook quote",
      '<div><b>From:</b> <a href="mailto:agent@caf-gpt.com">CAF-GPT</a><br><b>Sent:</b> October 28, 2026 11:29 AM</div>',
      "From: CAF-GPT (agent@caf-gpt.com)\nSent: October 28, 2026 11:29 AM",
    ],
    [
      "French Outlook quote",
      '<div><b>De :</b> <a href="mailto:pacenote@caf-gpt.com">CAF-GPT</a></div><div><b>Envoyé :</b> dimanche 1er mars 2026 à 9 h 05</div>',
      "De : CAF-GPT (pacenote@caf-gpt.com)\nEnvoyé : dimanche 1er mars 2026 à 9 h 05",
    ],
    [
      "matching link label",
      '<a href="https://example.test/a">https://example.test/a</a>',
      "https://example.test/a",
    ],
    [
      "table and entities",
      "<table><tr><td>Été &amp; &lt;info&gt;</td><td> 123</td></tr></table>",
      "Été & <info> 123",
    ],
    ["malformed markup", "<p>One<p>Two <b>&amp; Three", "One\n\nTwo & Three"],
    ["blank input", "", ""],
    ["whitespace", " \n\t\r ", ""],
    ["plain text", "  No HTML\n here  ", "No HTML here"],
    ["extra blank lines", "<pre>First\n\n\n\nLast</pre>", "First\n\nLast"],
  ])("preserves the text bytes for %s", (_name, input, expected) => {
    expect(htmlToText(input)).toBe(expected);
  });

  it("falls back when the converter's DOM walk throws and isolates subsequent conversions", () => {
    const deepHtml = "<span>".repeat(20_000) + " Deep &amp;\n  text " + "</span>".repeat(20_000);

    expect(htmlToText("<p>Before &amp; here</p>")).toBe("Before & here");
    // An undecoded entity distinguishes the fallback from a successful DOM conversion.
    expect(htmlToText(deepHtml)).toBe("Deep &amp; text");
    expect(htmlToText("<p>After &amp; there</p>")).toBe("After & there");
    expect(htmlToText("<p>Before &amp; here</p>")).toBe("Before & here");
  });
});
