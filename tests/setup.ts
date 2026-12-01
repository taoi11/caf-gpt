/**
 * tests/setup.ts — resets shared test state between cases.
 */
import { beforeEach } from "vitest";
import { DocumentRetriever } from "../src/storage/DocumentRetriever";

// Isolate tests from the global DocumentRetriever cache.
beforeEach(() => DocumentRetriever.clearCache());
