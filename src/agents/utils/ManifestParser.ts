/**
 * src/agents/utils/ManifestParser.ts
 *
 * Shared parser for policy index markdown tables in `| Id | Title | File |` shape
 *
 * Top-level declarations:
 * - ManifestRow: One validated index row (id, title, file)
 * - ManifestIndex: Parsed rows plus the count of dropped table rows
 * - parseManifestIndex: Extracts ordered rows and counts malformed or unsafe table rows
 * - parseManifestRows: Extracts ordered Id/Title/File rows from a markdown table
 * - parseManifestTable: Extracts an Id-to-File map from a markdown table
 * - isHeaderRow: Recognizes the table header
 * - isSafeId: Validates a relative file identifier without traversal or absolute paths
 * - isSafeFilePath: Validates a relative file identifier that ends with .md
 */

import { StorageValidationError } from "../../errors";

const SEPARATOR_CELL_PATTERN = /^:?-{3,}:?$/;
const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;

/** One validated `| Id | Title | File |` row from a policy index. */
export interface ManifestRow {
  id: string;
  title: string;
  file: string;
}

/** Validate one manifest identifier, rejecting absolute paths, traversal, and empty segments. */
export function isSafeId(value: string): boolean {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    value.includes("\\") ||
    value.startsWith("/") ||
    WINDOWS_DRIVE_PATTERN.test(value)
  ) {
    return false;
  }

  return value
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        SAFE_SEGMENT_PATTERN.test(segment)
    );
}

/** Validate one manifest File value: a safe relative identifier ending in .md. */
export function isSafeFilePath(value: string): boolean {
  return value.endsWith(".md") && isSafeId(value);
}

/** Parsed policy index: allowlisted rows plus the count of table rows that failed validation. */
export interface ManifestIndex {
  rows: ManifestRow[];
  /** Table body rows dropped as malformed or unsafe (header and separator rows are not counted). */
  skippedRows: number;
}

/** Header cells of the shared policy index table, compared case-insensitively. */
const HEADER_CELLS = ["id", "title", "file"] as const;

/** Recognizes the `| Id | Title | File |` header in trimmed cells. */
function isHeaderRow(cells: string[]): boolean {
  return (
    cells.length === HEADER_CELLS.length &&
    cells.every((cell, index) => cell.toLowerCase() === HEADER_CELLS[index])
  );
}

/** Extract ordered, safe index rows, counting skipped rows and rejecting duplicate IDs. */
export function parseManifestIndex(markdown: string): ManifestIndex {
  const rows: ManifestRow[] = [];
  const ids = new Set<string>();
  let skippedRows = 0;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line.startsWith("|") || !line.endsWith("|")) continue;

    const parts = line.slice(1).split(/(?<!\\)\|/);

    if (parts.pop() !== "") {
      skippedRows += 1;
      continue;
    }

    const cells = parts.map((cell) => cell.replaceAll("\\|", "|").trim());
    const [id, title, file] = cells;

    if (cells.every((cell) => SEPARATOR_CELL_PATTERN.test(cell)) || isHeaderRow(cells)) continue;

    if (cells.length !== 3 || !isSafeId(id)) {
      skippedRows += 1;
      continue;
    }

    if (ids.has(id)) throw new StorageValidationError("Policy index contains duplicate IDs");

    ids.add(id);

    if (!isSafeFilePath(file)) {
      skippedRows += 1;
      continue;
    }

    rows.push({ id, title, file });
  }

  return { rows, skippedRows };
}

/** Extract ordered valid rows; use parseManifestIndex when skipped-row counts matter. */
export function parseManifestRows(markdown: string): ManifestRow[] {
  return parseManifestIndex(markdown).rows;
}

/** Parse a `| Id | Title | File |` markdown table into an Id-to-File map. Invalid rows are skipped silently. */
export function parseManifestTable(markdown: string): Map<string, string> {
  return new Map(parseManifestRows(markdown).map(({ id, file }) => [id, file]));
}
