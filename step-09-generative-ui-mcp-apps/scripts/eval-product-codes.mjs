#!/usr/bin/env node
/**
 * Measures the three product-code questions before and after hybrid search.
 *
 *   npm run eval:product-codes
 *
 * Search by meaning alone embeds product descriptions and the question. A code
 * such as P-04 is not a description, so the nearest description can be any
 * product. Hybrid search also matches product ids, names and words in the
 * description, and orders exact id/name matches first, word matches next and
 * nearest meaning last, exactly as FIND_PRODUCTS_SQL does.
 *
 * The script embeds the products and questions with the same provider as the
 * retrieval eval (the real Workers AI model with WORKERS_AI_API_TOKEN, or the
 * deterministic test embedder with EMBEDDING_PROVIDER=test). It prints both
 * top-one hit counts. If hybrid does not at least keep every hit semantic
 * search got and reach the recorded baseline, it exits non-zero.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  embedTexts,
  providerDescription,
} from "./embedding-client.mjs";
import { productSearchTerms } from "../src/retrieval-words.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const evalFile = path.join(projectRoot, "evals", "product-codes.json");

// Hybrid search found a product code's product first in all three questions.
const MIN_HYBRID_TOP_ONE = 3;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const data = JSON.parse(await readFile(evalFile, "utf8"));
const products = Array.isArray(data.products) ? data.products : [];
const questions = Array.isArray(data.questions) ? data.questions : [];
if (products.length === 0 || questions.length !== 3) {
  fail("evals/product-codes.json must list products and exactly 3 questions.");
}

const productVectors = await embedTexts(
  products.map((product) => product.description),
);
const questionVectors = await embedTexts(
  questions.map((question) => question.question),
);

const enrichedProducts = products.map((product, index) => ({
  ...product,
  name: product.name ?? product.productId,
  vector: productVectors[index],
}));

console.log(`Product-code eval: ${questions.length} questions`);
console.log(`Embedder: ${providerDescription()}`);

let semanticHits = 0;
let hybridHits = 0;

questions.forEach((item, index) => {
  const questionVector = questionVectors[index];
  const rankedByMeaning = enrichedProducts
    .map((product) => ({
      ...product,
      similarity: cosineSimilarity(questionVector, product.vector),
    }))
    .sort(
      (a, b) =>
        b.similarity - a.similarity ||
        a.productId.localeCompare(b.productId),
    );

  const terms = productSearchTerms(item.question);
  const rankedHybrid = rankedByMeaning
    .map((product) => {
      const id = product.productId.toLowerCase();
      const name = product.name.toLowerCase();
      const description = product.description.toLowerCase();
      const exactMatch = terms.includes(id) || terms.includes(name);
      const wordMatch = terms.some(
        (term) =>
          id.includes(term) ||
          name.includes(term) ||
          description.includes(term),
      );
      return { ...product, exactMatch, wordMatch };
    })
    .sort(
      (a, b) =>
        Number(b.exactMatch) - Number(a.exactMatch) ||
        Number(b.wordMatch) - Number(a.wordMatch) ||
        b.similarity - a.similarity ||
        a.productId.localeCompare(b.productId),
    );

  const semanticTop = rankedByMeaning[0]?.productId;
  const hybridTop = rankedHybrid[0]?.productId;
  const semanticHit = semanticTop === item.expectedProductId;
  const hybridHit = hybridTop === item.expectedProductId;
  if (semanticHit) semanticHits += 1;
  if (hybridHit) hybridHits += 1;

  console.log(
    `${index + 1}. ${item.id} expected ${item.expectedProductId}; ` +
      `semantic top: ${semanticTop} ${semanticHit ? "PASS" : "FAIL"}; ` +
      `hybrid top: ${hybridTop} ${hybridHit ? "PASS" : "FAIL"} ` +
      `(terms: ${terms.join(", ")})`,
  );
});

console.log(
  `Top-one found: semantic-only ${semanticHits}/${questions.length}, hybrid ${hybridHits}/${questions.length}`,
);

if (hybridHits < semanticHits) {
  fail(
    "Hybrid search lost a product-code question that semantic search found. Do not keep hybrid in this form.",
  );
}
if (hybridHits < MIN_HYBRID_TOP_ONE) {
  fail(
    `Hybrid product-code hits dropped below the baseline (${MIN_HYBRID_TOP_ONE}/${questions.length}).`,
  );
}

console.log(
  hybridHits > semanticHits
    ? `Hybrid improves top-one product-code hits by ${hybridHits - semanticHits}; keep FIND_PRODUCTS_SQL hybrid.`
    : "Hybrid did not improve on semantic-only; the question set does not justify keeping the word boost.",
);
