/**
 * Embedding client for local scripts (npm run embed, npm run eval:retrieval).
 *
 * Calls the same Workers AI model the Worker uses (`@cf/baai/bge-m3`, 1,024
 * dimensions) through Cloudflare's REST API, with WORKERS_AI_API_TOKEN (and
 * WORKERS_AI_ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID) from the git-ignored .env.
 * The token is deliberately not named CLOUDFLARE_API_TOKEN, because the cf CLI
 * picks that variable up for deploys and other commands.
 *
 * Set EMBEDDING_PROVIDER=test to use the deterministic test embedder instead:
 * no network, no token, same 1,024-number shape. CI uses it for the retrieval
 * eval; the Worker uses the AI binding in production.
 *
 * Passages and questions are always embedded with the same EMBEDDING_MODEL:
 * vectors from different models are not comparable even when both have 1,024
 * numbers.
 */

import {
  EMBEDDING_MODEL,
  validateEmbeddingVectors,
} from "../src/embedding-format.ts";
import { testEmbed } from "../src/test-embedder.ts";

export const EMBEDDING_PROVIDER =
  process.env.EMBEDDING_PROVIDER === "test" ? "test" : "workers-ai";

const EMBED_BATCH_SIZE = 20;

function requiredEnv(name, hint) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. ${hint}`);
  return value;
}

async function embedWithWorkersAi(texts) {
  const token = requiredEnv(
    "WORKERS_AI_API_TOKEN",
    "Add it to the git-ignored .env file (not as CLOUDFLARE_API_TOKEN, which cf reads for deploys), or set EMBEDDING_PROVIDER=test.",
  );
  const accountId =
    process.env.WORKERS_AI_ACCOUNT_ID?.trim() ||
    process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!accountId) {
    throw new Error(
      "WORKERS_AI_ACCOUNT_ID is not set. Add your Cloudflare account id to the git-ignored .env file, or set EMBEDDING_PROVIDER=test.",
    );
  }

  const vectors = [];
  for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE);
    let response;
    try {
      response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: batch }),
          signal: AbortSignal.timeout(30_000),
        },
      );
    } catch (error) {
      throw new Error(
        `Could not reach Workers AI for ${EMBEDDING_MODEL}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload?.success) {
      const messages = Array.isArray(payload?.errors)
        ? payload.errors.map((error) => error?.message).filter(Boolean)
        : [];
      throw new Error(
        `Workers AI embedding request failed (HTTP ${response.status}${messages.length ? `: ${messages.join("; ")}` : ""}).`,
      );
    }

    const data = payload?.result?.data;
    try {
      vectors.push(...validateEmbeddingVectors(data, batch.length));
    } catch (error) {
      throw new Error(
        `Workers AI returned an invalid embedding for ${EMBEDDING_MODEL}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return vectors;
}

/** Embed a batch of texts using the selected provider. */
export async function embedTexts(texts) {
  if (texts.length === 0) return [];
  for (const text of texts) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error("Cannot embed an empty text.");
    }
  }
  if (EMBEDDING_PROVIDER === "test") {
    return validateEmbeddingVectors(testEmbed(texts), texts.length);
  }
  return embedWithWorkersAi(texts);
}

export function providerDescription() {
  return EMBEDDING_PROVIDER === "test"
    ? `deterministic test embedder (${EMBEDDING_MODEL}, 1,024 dimensions)`
    : `Workers AI ${EMBEDDING_MODEL} (1,024 dimensions)`;
}
