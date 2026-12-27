#!/usr/bin/env node
/**
 * Measures retrieval on the fixed question set in evals/retrieval.json.
 *
 *   npm run eval:retrieval
 *
 * For each company's question, it splits that company's policy files into
 * passages exactly as the Worker and embed script do, ranks them by cosine
 * similarity against the question, and reports:
 *   - found in the top three: the expected document and line is among the
 *     first three passages at or above SIMILARITY_THRESHOLD;
 *   - correct abstention: for an off-topic question, no passage in the top
 *     three reaches the threshold.
 *
 * Locally with WORKERS_AI_API_TOKEN in the git-ignored .env, this embeds with
 * the real model (bge-m3 on Workers AI), so you can tune
 * SIMILARITY_THRESHOLD in src/retrieval-config.ts. CI sets
 * EMBEDDING_PROVIDER=test and runs the same questions against the
 * deterministic test embedder, with no network or token. The command exits
 * non-zero if found-in-top-three or correct-abstention drops below the
 * recorded baseline, so a retrieval regression fails the build.
 *
 * The eval reads the policy files directly and computes cosine similarity the
 * same way pgvector's `<=>` does. The Worker's SQL path under RLS is covered
 * separately by the retrieval tests.
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_PROVIDER,
  embedTexts,
  providerDescription,
} from "./embedding-client.mjs";
import { splitPolicyPassages } from "../src/policy-text.ts";
import {
  RETRIEVAL_TOP_K,
  SIMILARITY_THRESHOLD,
} from "../src/retrieval-config.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policiesRoot = path.join(projectRoot, "policies");
const evalFile = path.join(projectRoot, "evals", "retrieval.json");

// Baseline recorded for the fixed question set. Any drop fails the run.
const MIN_FOUND_IN_TOP_THREE = 10;
const MIN_CORRECT_ABSTENTIONS = 2;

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

async function loadPassages(orgId) {
  const folder = path.join(policiesRoot, orgId);
  const entries = await readdir(folder, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const passages = [];
  for (const file of files) {
    const content = await readFile(path.join(folder, file), "utf8");
    for (const passage of splitPolicyPassages(content)) {
      passages.push({
        documentId: file,
        line: passage.line,
        content: passage.content,
      });
    }
  }
  if (passages.length === 0) {
    throw new Error(`No policy passages found for ${orgId}.`);
  }
  return passages;
}

const evalData = JSON.parse(await readFile(evalFile, "utf8"));
const questions = Array.isArray(evalData.questions) ? evalData.questions : [];
if (questions.length !== 12) {
  fail(`evals/retrieval.json must contain exactly 12 questions; found ${questions.length}.`);
}

const orgIds = [...new Set(questions.map((question) => question.orgId))];
const corpus = new Map();
for (const orgId of orgIds) {
  const passages = await loadPassages(orgId);
  // Embed all passages for this company in one place; both sides use the same
  // selected embedder and model, exactly as the Worker and embed script do.
  const vectors = await embedTexts(passages.map((passage) => passage.content));
  corpus.set(
    orgId,
    passages.map((passage, index) => ({ ...passage, vector: vectors[index] })),
  );
}

const questionVectors = await embedTexts(
  questions.map((question) => question.question),
);

console.log(`Retrieval eval: ${questions.length} questions`);
console.log(`Embedder: ${providerDescription()}`);
console.log(`Top K: ${RETRIEVAL_TOP_K}, similarity threshold: ${SIMILARITY_THRESHOLD}`);

let foundInTopThree = 0;
let answerableTotal = 0;
let correctAbstentions = 0;
let abstainTotal = 0;
let aborted = false;

questions.forEach((item, index) => {
  const orgId = item.orgId;
  const passages = corpus.get(orgId);
  if (!passages || !Array.isArray(passages)) {
    fail(`Question ${item.id}: no corpus loaded for org ${orgId}.`);
  }
  const questionVector = questionVectors[index];
  const ranked = passages
    .map((passage) => ({
      documentId: passage.documentId,
      line: passage.line,
      similarity: cosineSimilarity(questionVector, passage.vector),
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, RETRIEVAL_TOP_K);
  const matches = ranked.filter(
    (match) => match.similarity >= SIMILARITY_THRESHOLD,
  );
  const topText = ranked
    .map(
      (match) =>
        `${match.documentId}:${match.line} ${match.similarity.toFixed(3)}`,
    )
    .join(", ");

  if (item.expected === "abstain") {
    abstainTotal += 1;
    const passed = matches.length === 0;
    if (passed) correctAbstentions += 1;
    else aborted = true;
    console.log(
      `${index + 1}. [${passed ? "PASS" : "FAIL"}] ${item.id} (${orgId}) expected abstain; top: ${topText}`,
    );
    return;
  }

  answerableTotal += 1;
  const expected = item.expected;
  const passed = matches.some(
    (match) =>
      match.documentId === expected.documentId && match.line === expected.line,
  );
  if (passed) foundInTopThree += 1;
  else aborted = true;
  console.log(
    `${index + 1}. [${passed ? "PASS" : "FAIL"}] ${item.id} (${orgId}) expected ${expected.documentId}:${expected.line}; top: ${topText}`,
  );
});

const foundRate = answerableTotal === 0 ? 0 : foundInTopThree / answerableTotal;
const abstainRate = abstainTotal === 0 ? 0 : correctAbstentions / abstainTotal;
console.log(
  `Found in top three: ${foundInTopThree}/${answerableTotal} (${(foundRate * 100).toFixed(1)}%)`,
);
console.log(
  `Correct abstentions: ${correctAbstentions}/${abstainTotal} (${(abstainRate * 100).toFixed(1)}%)`,
);

if (
  foundInTopThree < MIN_FOUND_IN_TOP_THREE ||
  correctAbstentions < MIN_CORRECT_ABSTENTIONS
) {
  console.error(
    `Retrieval dropped below the baseline (found in top three >= ${MIN_FOUND_IN_TOP_THREE}, correct abstentions >= ${MIN_CORRECT_ABSTENTIONS}).`,
  );
  process.exit(1);
}

if (aborted) {
  // The why-nots above matter to a person tuning the threshold; still fail.
  console.error("At least one question failed; fix retrieval or the threshold before merging.");
  process.exit(1);
}

console.log(
  `Baseline met (found in top three >= ${MIN_FOUND_IN_TOP_THREE}, correct abstentions >= ${MIN_CORRECT_ABSTENTIONS}).`,
);
