/**
 * The embedding model contract shared by the Worker, the embed script and the
 * retrieval eval: one model, 1,024 dimensions per vector.
 *
 * Self-contained so Node's type stripping can import it directly.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

/**
 * Checks that a batch of vectors has exactly one 1,024-number vector per input
 * text. Throws with a clear message rather than letting a short, empty or NaN
 * vector reach Postgres, where the mismatch would fail later with a less
 * useful error (or store a useless vector).
 */
export function validateEmbeddingVectors(
  value: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(value)) {
    throw new Error("The embedding response has no list of vectors.");
  }
  if (value.length !== expectedCount) {
    throw new Error(
      `The embedder returned ${value.length} vector(s) for ${expectedCount} text(s).`,
    );
  }

  return value.map((vector, index) => {
    if (!Array.isArray(vector)) {
      throw new Error(`Embedding ${index + 1} is not a list of numbers.`);
    }
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding ${index + 1} has ${vector.length} numbers; ${EMBEDDING_MODEL} must return ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    for (const number of vector) {
      if (typeof number !== "number" || !Number.isFinite(number)) {
        throw new Error(
          `Embedding ${index + 1} contains a value that is not a finite number.`,
        );
      }
    }
    return vector as number[];
  });
}

/**
 * A vector as pgvector input text (`[0.1,0.2,...]`). Passed as a bound
 * parameter cast with `$n::vector`, never interpolated into SQL.
 */
export function formatVectorLiteral(vector: number[]): string {
  const [validated] = validateEmbeddingVectors([vector], 1);
  return JSON.stringify(validated);
}
