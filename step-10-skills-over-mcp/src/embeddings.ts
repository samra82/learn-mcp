/**
 * Embed text with the same model on both sides of a search.
 *
 * Passages and questions must be embedded by the same model
 * (`@cf/baai/bge-m3`, 1,024 dimensions): two models place similar meanings in
 * unrelated coordinate spaces, so comparing one model's passage vectors with
 * another model's question vectors gives meaningless distances even when both
 * produce 1,024 numbers. `npm run embed` and the Worker's `embedTexts` both
 * declare EMBEDDING_MODEL from embedding-format.ts for that reason.
 *
 * In production and local dev the Worker uses the `AI` binding. Tests and CI
 * select the deterministic test embedder with EMBEDDING_PROVIDER=test, so they
 * need no network, no API token and no Cloudflare login. The provider value is
 * set in cloudflare.config.ts (workers-ai) and overridden in vitest.config.ts
 * (test), never by a tool argument.
 */

import {
  EMBEDDING_MODEL,
  validateEmbeddingVectors,
} from "./embedding-format";
import { testEmbed } from "./test-embedder";

export type EmbeddingEnv = {
  AI: Ai;
  EMBEDDING_PROVIDER?: string;
};

export class EmbeddingError extends Error {
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "EmbeddingError";
    this.cause = cause;
  }
}

// Small enough to keep one Workers AI request well within the model's limits
// while still batching passages; add_policy_document may add up to 100 rules.
const EMBED_BATCH_SIZE = 20;

export async function embedTexts(
  env: EmbeddingEnv,
  texts: string[],
): Promise<number[][]> {
  if (texts.length === 0) return [];
  for (const text of texts) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new EmbeddingError("Cannot embed an empty text.");
    }
  }

  if (env.EMBEDDING_PROVIDER === "test") {
    try {
      return validateEmbeddingVectors(testEmbed(texts), texts.length);
    } catch (error) {
      throw new EmbeddingError(
        "The deterministic test embedder returned an invalid vector shape.",
        error,
      );
    }
  }

  const vectors: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE);
    let raw: unknown;
    try {
      raw = await env.AI.run(EMBEDDING_MODEL, { text: batch });
    } catch (error) {
      throw new EmbeddingError(
        "Workers AI could not embed the text. Check the AI binding and try again.",
        error,
      );
    }

    const data =
      raw && typeof raw === "object"
        ? (raw as { data?: unknown }).data
        : undefined;
    try {
      vectors.push(...validateEmbeddingVectors(data, batch.length));
    } catch (error) {
      throw new EmbeddingError(
        `Workers AI returned an invalid embedding for ${EMBEDDING_MODEL}.`,
        error,
      );
    }
  }

  return vectors;
}
