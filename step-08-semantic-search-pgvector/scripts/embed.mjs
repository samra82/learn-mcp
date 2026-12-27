#!/usr/bin/env node
/**
 * Loads the policy files and product descriptions with embeddings.
 *
 *   npm run embed
 *
 * What it does, per company folder in policies/<orgId>/:
 *   - splits each .md file into one passage per rule and embeds the rules;
 *   - replaces the document and its passages in one transaction;
 *   - embeds each product description of that company (products that have a
 *     description) into products.description_embedding.
 *
 * It runs on your machine and calls Workers AI with an API token kept in the
 * git-ignored .env file as WORKERS_AI_API_TOKEN (plus WORKERS_AI_ACCOUNT_ID).
 * Do not name the token CLOUDFLARE_API_TOKEN: the cf CLI reads that variable
 * (from the environment or .env) for deploys and other commands. The deployed
 * Worker never reads this token; it uses its AI binding.
 *
 * Set EMBEDDING_PROVIDER=test to use the deterministic test embedder instead
 * (no network or token), which is also useful for local smoke tests and CI.
 *
 * Passages and questions must use the same model: this script embeds passages
 * with EMBEDDING_MODEL from src/embedding-format.ts, the same constant the
 * Worker's embedTexts() passes to AI.run, so query vectors and stored vectors
 * live in the same space.
 *
 * Database connections come from the owner URLs in the git-ignored .dev.vars
 * (DATABASE_URL for the shared database, DATABASE_URL_ENTERPRISE for the
 * dedicated tier), and each company's transaction sets app.tenant_id locally
 * so forced row-level security accepts only that company's rows.
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { formatVectorLiteral } from "../src/embedding-format.ts";
import {
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_PASSAGES,
  policyTitle,
  splitPolicyPassages,
} from "../src/policy-text.ts";
import {
  EMBEDDING_PROVIDER,
  embedTexts,
  providerDescription,
} from "./embedding-client.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policiesRoot = path.join(projectRoot, "policies");

function requireEnv(name, hint) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. ${hint}`);
  return value;
}

async function listCompanyFolders() {
  const entries = await readdir(policiesRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function readCompanyPolicies(orgId) {
  const folder = path.join(policiesRoot, orgId);
  const entries = await readdir(folder, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const documents = [];
  for (const file of files) {
    const content = await readFile(path.join(folder, file), "utf8");
    if (content.length > MAX_POLICY_DOCUMENT_CHARS) {
      throw new Error(
        `${orgId}/${file} has ${content.length} characters; the limit is ${MAX_POLICY_DOCUMENT_CHARS}.`,
      );
    }
    const passages = splitPolicyPassages(content);
    if (passages.length === 0) {
      throw new Error(`${orgId}/${file} has no rule lines to embed.`);
    }
    if (passages.length > MAX_POLICY_PASSAGES) {
      throw new Error(
        `${orgId}/${file} has ${passages.length} rules; the limit is ${MAX_POLICY_PASSAGES}.`,
      );
    }
    documents.push({
      documentId: file,
      title: policyTitle(content, file),
      passages,
    });
  }

  if (documents.length === 0) {
    throw new Error(`No .md policy files found in policies/${orgId}/.`);
  }
  return documents;
}

async function connect(url, label) {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  client.label = label;
  return client;
}

async function resolveOwnerUrl(sharedUrl, orgId) {
  const shared = await connect(sharedUrl, "DATABASE_URL");
  try {
    await shared.query("BEGIN");
    await shared.query("SELECT set_config('app.tenant_id', $1::text, true)", [orgId]);
    const { rows } = await shared.query(
      "SELECT database_binding FROM public.tenants WHERE org_id = $1 LIMIT 1",
      [orgId],
    );
    await shared.query("COMMIT");
    if (rows[0]?.database_binding === "HYPERDRIVE_ENTERPRISE") {
      const enterpriseUrl = process.env.DATABASE_URL_ENTERPRISE?.trim();
      if (!enterpriseUrl) {
        throw new Error(
          `${orgId} is routed to the enterprise database, but DATABASE_URL_ENTERPRISE is not set in .dev.vars.`,
        );
      }
      return enterpriseUrl;
    }
    return sharedUrl;
  } catch (error) {
    try {
      await shared.query("ROLLBACK");
    } catch {
      // The connection may already be closed; the original error is what matters.
    }
    throw error;
  } finally {
    await shared.end();
  }
}

async function readProductDescriptions(client, orgId) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [orgId]);
    const { rows } = await client.query(
      `SELECT product_id, description
         FROM public.products
        WHERE org_id = $1
          AND description IS NOT NULL
        ORDER BY product_id`,
      [orgId],
    );
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function insertPassages(client, orgId, documentId, passages) {
  for (let offset = 0; offset < passages.length; offset += 20) {
    const batch = passages.slice(offset, offset + 20);
    const placeholders = [];
    const parameters = [];
    for (const passage of batch) {
      const base = parameters.length;
      placeholders.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::vector)`,
      );
      parameters.push(
        orgId,
        documentId,
        passage.line,
        passage.content,
        formatVectorLiteral(passage.embedding),
      );
    }
    await client.query(
      `INSERT INTO public.policy_passages
         (org_id, document_id, line, content, embedding)
       VALUES ${placeholders.join(", ")}`,
      parameters,
    );
  }
}

async function loadCompany(orgId) {
  const sharedUrl = requireEnv(
    "DATABASE_URL",
    "Add the Neon owner connection string to the git-ignored .dev.vars file.",
  );
  const ownerUrl = await resolveOwnerUrl(sharedUrl, orgId);
  const documents = await readCompanyPolicies(orgId);
  const client = await connect(ownerUrl, orgId);

  try {
    const products = await readProductDescriptions(client, orgId);
    const documentTexts = documents.flatMap((document) =>
      document.passages.map((passage) => passage.content),
    );
    const productTexts = products.map((product) => product.description);
    const vectors = await embedTexts([...documentTexts, ...productTexts]);
    const documentVectors = vectors.slice(0, documentTexts.length);
    const productVectors = vectors.slice(documentTexts.length);
    if (productVectors.length !== productTexts.length) {
      throw new Error("Embedding count did not match product count.");
    }

    let vectorOffset = 0;
    const embeddedDocuments = documents.map((document) => {
      const passages = document.passages.map((passage) => {
        const embedding = documentVectors[vectorOffset];
        vectorOffset += 1;
        if (!embedding) throw new Error("Embedding count did not match passage count.");
        return { ...passage, embedding };
      });
      return { ...document, passages };
    });

    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1::text, true)", [orgId]);

      for (const document of embeddedDocuments) {
        await client.query(
          `INSERT INTO public.policy_documents
             (org_id, document_id, title, updated_at, updated_by)
           VALUES ($1, $2, $3, now(), 'system:embed')
           ON CONFLICT (org_id, document_id) DO UPDATE
             SET title = EXCLUDED.title,
                 updated_at = now(),
                 updated_by = EXCLUDED.updated_by`,
          [orgId, document.documentId, document.title],
        );
        await client.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [orgId, document.documentId],
        );
        await insertPassages(client, orgId, document.documentId, document.passages);
      }

      for (let index = 0; index < products.length; index += 1) {
        await client.query(
          `UPDATE public.products
              SET description_embedding = $3::vector
            WHERE org_id = $1 AND product_id = $2`,
          [orgId, products[index].product_id, formatVectorLiteral(productVectors[index])],
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    const passageCount = embeddedDocuments.reduce(
      (total, document) => total + document.passages.length,
      0,
    );
    console.log(
      `${orgId}: ${embeddedDocuments.length} document(s), ${passageCount} passage(s), ${products.length} product description(s).`,
    );
  } finally {
    await client.end();
  }
}

if (EMBEDDING_PROVIDER === "workers-ai" && !process.env.WORKERS_AI_API_TOKEN?.trim()) {
  console.error(
    "WORKERS_AI_API_TOKEN is not set. Add it to the git-ignored .env file (not as CLOUDFLARE_API_TOKEN), or run with EMBEDDING_PROVIDER=test for the deterministic embedder.",
  );
  process.exit(1);
}

const orgIds = await listCompanyFolders();
if (orgIds.length === 0) {
  console.error("No company folders found in policies/. Nothing was loaded.");
  process.exit(1);
}

console.log(`Embedding with ${providerDescription()}.`);

for (const orgId of orgIds) {
  await loadCompany(orgId);
}
console.log("Done. Passages and product descriptions now have embeddings; run npm run eval:retrieval to measure retrieval.");
