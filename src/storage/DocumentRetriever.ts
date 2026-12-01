/**
 * src/storage/DocumentRetriever.ts
 *
 * Document retriever for R2 storage
 *
 * Top-level declarations:
 * - DocumentRetriever: Loads R2 documents and keeps a bounded isolate-local LRU cache
 */

import { StorageConnectionError, StorageNotFoundError, StorageValidationError } from "../errors";
import { getSafeErrorMetadata, Logger } from "../Logger";

interface CacheEntry {
  content: string;
  expiresAt: number;
}

interface BucketCache {
  documents: Map<string, CacheEntry>;
  latestReads: Map<string, symbol>;
}

/** Reuses recent R2 reads across instances with the same bucket binding. */
export class DocumentRetriever {
  private static bucketCaches = new WeakMap<R2Bucket, BucketCache>();
  private static readonly MAX_CACHE_SIZE = 50; // Limit size to prevent memory leaks (OOM)
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL to prevent serving stale data

  /** Clears all bucket caches, primarily for testing. */
  public static clearCache(): void {
    DocumentRetriever.bucketCaches = new WeakMap();
  }

  private logger = Logger.getInstance();

  constructor(private r2Bucket: R2Bucket) {}

  // Get document content from R2 storage
  async getDocument(agentName: string, filename: string): Promise<string> {
    try {
      this.logger.info("Retrieving document", { agentName });

      if (!agentName || !filename) {
        throw new StorageValidationError("Invalid agent name or filename provided");
      }

      if (!this.r2Bucket) {
        throw new StorageConnectionError("R2 bucket not available");
      }

      const key = `${agentName}/${filename}`;
      let bucketCache = DocumentRetriever.bucketCaches.get(this.r2Bucket);

      if (!bucketCache) {
        bucketCache = { documents: new Map(), latestReads: new Map() };
        DocumentRetriever.bucketCaches.set(this.r2Bucket, bucketCache);
      }

      const cache = bucketCache.documents;
      const cached = cache.get(key);

      if (cached) {
        // Remove stale entries and move live hits to the back for LRU eviction.
        cache.delete(key);

        if (Date.now() < cached.expiresAt) {
          cache.set(key, cached);
          this.logger.debug("Document retrieved from cache", { agentName });

          return cached.content;
        }
      }

      return await this.readDocument(key, agentName, bucketCache);
    } catch (error) {
      if (
        error instanceof StorageValidationError ||
        error instanceof StorageNotFoundError ||
        error instanceof StorageConnectionError
      ) {
        throw error;
      }

      this.logger.error("Error retrieving document", {
        agentName,
        ...getSafeErrorMetadata(error),
      });
      throw new StorageConnectionError(
        `Failed to retrieve document: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /** Reads from R2; only the latest miss for a key may populate the cache. */
  private async readDocument(
    key: string,
    agentName: string,
    bucketCache: BucketCache
  ): Promise<string> {
    const { documents, latestReads } = bucketCache;
    const read = Symbol();
    latestReads.set(key, read);

    try {
      const object = await this.r2Bucket.get(key);

      if (!object) {
        this.logger.warn("Document not found", { agentName });
        throw new StorageNotFoundError(`Document not found: ${key}`);
      }

      const content = await object.text();

      if (!content || content.trim().length === 0) {
        this.logger.warn("Document is empty", { agentName });
        throw new StorageNotFoundError(`Document is empty: ${key}`);
      }

      if (latestReads.get(key) === read) {
        documents.set(key, { content, expiresAt: Date.now() + DocumentRetriever.CACHE_TTL_MS });

        if (documents.size > DocumentRetriever.MAX_CACHE_SIZE) {
          const oldestKey = documents.keys().next().value;

          if (oldestKey !== undefined) documents.delete(oldestKey);
        }
      }

      this.logger.info("Document retrieved successfully", { agentName, size: content.length });

      return content;
    } finally {
      if (latestReads.get(key) === read) latestReads.delete(key);
    }
  }
}
