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

/** Reuses recent R2 reads across instances in the same isolate. */
export class DocumentRetriever {
  private static documentCache = new Map<string, CacheEntry>();
  private static readonly MAX_CACHE_SIZE = 50; // Limit size to prevent memory leaks (OOM)
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL to prevent serving stale data

  /** ⚡ Bolt: Expose a way to clear the cache, primarily for testing purposes */
  public static clearCache(): void {
    DocumentRetriever.documentCache.clear();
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

      const cache = DocumentRetriever.documentCache;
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

      cache.set(key, {
        content,
        expiresAt: Date.now() + DocumentRetriever.CACHE_TTL_MS,
      });

      // Keep cache strictly bounded even when concurrent requests insert around the same time.
      while (cache.size > DocumentRetriever.MAX_CACHE_SIZE) {
        const oldestKey = cache.keys().next().value;

        if (oldestKey === undefined) {
          break;
        }

        cache.delete(oldestKey);
      }

      this.logger.info("Document retrieved successfully", { agentName, size: content.length });

      return content;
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
}
