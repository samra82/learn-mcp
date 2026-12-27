/**
 * A deterministic stand-in embedder for tests and CI.
 *
 * It hashes each word of a text into one of 1,024 buckets, adds the counts
 * and normalizes the vector to unit length. Cosine similarity then measures
 * shared words, so tests can verify ranking, citations, the threshold and
 * abstaining without a network call, a Workers AI token or a Cloudflare login.
 *
 * It is NOT the real model and does not understand synonyms: the Worker uses
 * `@cf/baai/bge-m3` in production and for the measured retrieval run. Its
 * only contract is the same output shape: one vector of 1,024 finite numbers
 * per input text.
 *
 * Self-contained on purpose: the embed and eval scripts import this `.ts` file
 * directly with Node's type stripping, alongside the Worker's TypeScript build.
 */

export const EMBEDDING_DIMENSIONS = 1024;

const STOP_WORDS = new Set([
  "a", "about", "after", "all", "also", "am", "an", "and", "any", "are", "as",
  "at", "be", "because", "been", "before", "being", "between", "both", "but",
  "by", "can", "could", "did", "do", "does", "doing", "done", "each", "for",
  "from", "had", "has", "have", "having", "he", "her", "here", "hers", "him",
  "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "may",
  "me", "might", "more", "most", "must", "my", "no", "not", "now", "of", "on",
  "once", "only", "or", "other", "our", "ours", "out", "over", "own", "same",
  "shall", "she", "should", "so", "some", "such", "than", "that", "the",
  "their", "theirs", "them", "then", "there", "these", "they", "this", "those",
  "through", "to", "too", "under", "until", "up", "very", "was", "we", "were",
  "what", "when", "where", "which", "while", "who", "whom", "why", "will",
  "with", "would", "you", "your", "yours",
]);

/**
 * A light, deterministic word stem so "discounts"/"discount" and
 * "reported"/"report" match. It only has to be good enough for tests and CI,
 * which embed both sides with the same function.
 */
function normalizeToken(token: string): string {
  let stem = token;
  if (stem.length > 4 && stem.endsWith("ies")) {
    return `${stem.slice(0, -3)}y`;
  }
  if (
    stem.length > 3 &&
    stem.endsWith("s") &&
    !stem.endsWith("ss") &&
    !stem.endsWith("us") &&
    !stem.endsWith("is")
  ) {
    stem = stem.slice(0, -1);
  }
  if (stem.length > 4 && stem.endsWith("ed")) {
    stem = stem.slice(0, -2);
  } else if (stem.length > 5 && stem.endsWith("ing")) {
    stem = stem.slice(0, -3);
  }
  if (stem.length > 3 && stem.endsWith("e")) {
    stem = stem.slice(0, -1);
  }
  return stem;
}

function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const tokens: string[] = [];
  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;
    if (word.length < 2) continue;
    tokens.push(normalizeToken(word));
  }
  return tokens;
}

function bucketFor(token: string): number {
  // FNV-1a, 32-bit: small, fast and the same in every JavaScript runtime.
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % EMBEDDING_DIMENSIONS;
}

/** One deterministic unit vector of 1,024 numbers for a text. */
export function testEmbedOne(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);

  for (const token of tokens) {
    vector[bucketFor(token)] += 1;
  }

  // Every input is validated nonblank, but text could be all stop words (or
  // only digits never seen before). Give it a fixed unit vector rather than a
  // zero vector, which has no direction for cosine distance.
  let norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) {
    vector[0] = 1;
    norm = 1;
  }
  return vector.map((value) => value / norm);
}

/** Batch form, matching embed()'s input and output shape. */
export function testEmbed(texts: string | string[]): number[][] {
  const inputs = Array.isArray(texts) ? texts : [texts];
  return inputs.map(testEmbedOne);
}
