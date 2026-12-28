/**
 * Search by meaning inside the same Neon database and the same row-level
 * security rules as the sales tables.
 *
 * - `search_sales_policy` embeds the question, finds up to three nearest
 *   passages for the signed-in company, and returns each with its document,
 *   line and similarity. Below the threshold it returns no passages and
 *   `abstained: true`, so the model says the policies do not cover it instead
 *   of answering from the closest wrong rule.
 * - `find_products` embeds a product question and ranks the company's product
 *   descriptions by meaning.
 * - `add_policy_document` (admins only) splits one document into one passage
 *   per rule, embeds the rules, and replaces the previous version of that
 *   document in one transaction.
 *
 * The company always comes from `tenant.orgId`, never a tool argument. Every
 * query runs through `forTenant()` with `app.tenant_id` set and forced RLS, and
 * the SQL also filters `org_id = $1` as a second lock. Passages and questions
 * are embedded with the same model (`@cf/baai/bge-m3`, 1,024 dimensions) via
 * `embedTexts`.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant, logDbError, type DatabaseEnv, type Db } from "./db";
import { formatVectorLiteral } from "./embedding-format";
import { embedTexts, type EmbeddingEnv } from "./embeddings";
import {
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_PASSAGES,
  policyTitle,
  splitPolicyPassages,
} from "./policy-text";
import {
  PRODUCT_SEARCH_LIMIT,
  RETRIEVAL_TOP_K,
  SIMILARITY_THRESHOLD,
} from "./retrieval-config";
import { FIND_PRODUCTS_SQL, SEARCH_POLICY_SQL } from "./retrieval-sql";
import { productSearchTerms } from "./retrieval-words";
import { errorResult, noIdentity } from "./sales";
import type { TenantContext } from "./tenant";

export type RetrievalEnv = DatabaseEnv & EmbeddingEnv;

// ---------------------------------------------------------------------------
// Shared schemas and result helpers
// ---------------------------------------------------------------------------

const passageSchema = z.object({
  documentId: z
    .string()
    .describe("Document file id, for example returns.md. Cite it with line."),
  title: z.string().describe("Human title of the policy document."),
  line: z.number().int().describe("1-based line number of the rule in that document."),
  content: z.string().describe("The rule text found for the question."),
  similarity: z
    .number()
    .describe("Cosine similarity between question and passage; higher is closer."),
});

const productMatchSchema = z.object({
  productId: z.string().describe("Product id, for example P-04."),
  name: z.string(),
  description: z.string().describe("The product description that was matched."),
  similarity: z
    .number()
    .describe("Cosine similarity between query and description; higher is closer."),
});

type PassageRow = {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
};

type ProductRow = {
  product_id: string;
  name: string;
  description: string;
  similarity: number;
};

function logEmbeddingFailure(label: string, error: unknown) {
  const name = error instanceof Error ? error.name : "unknown";
  console.error(`retrieval: ${label} embedding failed`, name);
}

async function searchPassages(
  env: RetrievalEnv,
  tenant: TenantContext,
  question: string,
) {
  const [questionVector] = await embedTexts(env, [question]);
  return forTenant({ env, tenant }, async (db) => {
    const { rows } = await db.query<PassageRow>(SEARCH_POLICY_SQL, [
      tenant.orgId,
      formatVectorLiteral(questionVector!),
      RETRIEVAL_TOP_K,
    ]);
    return rows;
  });
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerRetrievalTools(
  server: McpServer,
  options: { env: RetrievalEnv; tenant: TenantContext | undefined },
) {
  const { env, tenant } = options;

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies by meaning",
      description:
        "Answer a policy question (discounts, returns, credit terms) from the signed-in company's own policy documents. Ask in the user's own words; the server embeds the question and returns up to three nearest passages, each with documentId, title, line, content and similarity. Always cite the document and line you use, for example [returns.md line 4]. Below the similarity threshold it returns no passages, abstained: true and a message to give the user: say plainly that the company's policies do not cover the question and do not answer from memory. Use this before answering any policy question; it never accepts SQL or a company id.",
      inputSchema: z
        .object({
          question: z
            .string()
            .trim()
            .min(1, "Ask a policy question.")
            .max(500, "Keep the question under 500 characters.")
            .describe("The user's policy question in their own words."),
        })
        .strict(),
      outputSchema: z.object({
        question: z.string(),
        abstained: z
          .boolean()
          .describe("True when no passage reached the similarity threshold."),
        threshold: z
          .number()
          .describe("Lowest cosine similarity accepted as a policy match."),
        matches: z
          .array(passageSchema)
          .describe("Nearest passages at or above the threshold; empty when abstained."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      if (!tenant) return noIdentity();

      let rows: PassageRow[];
      try {
        rows = await searchPassages(env, tenant, question);
      } catch (error) {
        if (error instanceof Error && error.name === "EmbeddingError") {
          logEmbeddingFailure("search_sales_policy", error);
          return errorResult(
            "Could not search the company's policies right now because the question could not be embedded. Tell the user the search failed and try again once.",
          );
        }
        logDbError("retrieval: search_sales_policy failed", error);
        return errorResult(
          "Could not search the company's policies right now. Tell the user the database lookup failed and try again once; if it keeps failing, check that the database binding is configured and migration 009 has run.",
        );
      }

      const matches = rows
        .filter(
          (row) =>
            Number.isFinite(row.similarity) &&
            row.similarity >= SIMILARITY_THRESHOLD,
        )
        .map((row) => ({
          documentId: row.document_id,
          title: row.title,
          line: row.line,
          content: row.content,
          similarity: Number(row.similarity),
        }));

      const abstained = matches.length === 0;
      const structuredContent = {
        question,
        abstained,
        threshold: SIMILARITY_THRESHOLD,
        matches,
      };

      if (abstained) {
        return {
          // Results depend on the caller's company, so no shared cache may
          // reuse them for another caller.
          _meta: { cacheScope: "private" },
          content: [
            {
              type: "text" as const,
              text: "No policy passage for this company was similar enough to the question (or no policy documents are loaded), so the search abstained. Tell the user plainly that the company's policies do not cover this question; do not answer it from memory or from a guess. Suggest they ask a company admin or manager.",
            },
          ],
          structuredContent,
        };
      }

      const lines = matches
        .map(
          (match) =>
            `- [${match.documentId} line ${match.line}] (${match.title}, similarity ${match.similarity.toFixed(3)}): ${match.content}`,
        )
        .join("\n");

      return {
        _meta: { cacheScope: "private" },
        content: [
          {
            type: "text" as const,
            text: `Policy passages for "${question}". Cite the document id and line for every rule you use:\n${lines}`,
          },
        ],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning or code",
      description:
        "Find products from the signed-in company's catalog by what the user needs. Hybrid search matches exact product ids and names and query words first (for example P-04, or a word in a product's description), then ranks descriptions by meaning (for example, something for keeping drinks cold or a breakfast pastry). Returns up to five products with productId, name, description and similarity. Cite the product id and name from the results; never invent a product. Use when the user describes a product they want or names a product code; it never accepts SQL or a company id.",
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .min(1, "Describe what product you are looking for.")
            .max(300, "Keep the product search under 300 characters.")
            .describe("What kind of product the user is looking for, in their own words."),
        })
        .strict(),
      outputSchema: z.object({
        query: z.string(),
        matches: z.array(productMatchSchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      if (!tenant) return noIdentity();

      let rows: ProductRow[];
      try {
        const [queryVector] = await embedTexts(env, [query]);
        rows = await forTenant({ env, tenant }, async (db) => {
          const { rows: found } = await db.query<ProductRow>(FIND_PRODUCTS_SQL, [
            tenant.orgId,
            formatVectorLiteral(queryVector!),
            productSearchTerms(query),
            PRODUCT_SEARCH_LIMIT,
          ]);
          return found;
        });
      } catch (error) {
        if (error instanceof Error && error.name === "EmbeddingError") {
          logEmbeddingFailure("find_products", error);
          return errorResult(
            "Could not search products right now because the query could not be embedded. Tell the user the search failed and try again once.",
          );
        }
        logDbError("retrieval: find_products failed", error);
        return errorResult(
          "Could not search products right now. Tell the user the database lookup failed and try again once; if it keeps failing, check that the database binding is configured and migration 009 has run.",
        );
      }

      const matches = rows.map((row) => ({
        productId: row.product_id,
        name: row.name,
        description: row.description,
        similarity: Number(row.similarity),
      }));

      const text =
        matches.length === 0
          ? "No product descriptions are available to search for this company yet. Tell the user no matching products were found; an admin can load product descriptions and embeddings with `npm run embed`."
          : `Products matching "${query}". Cite the product id and name you use:\n${matches
              .map(
                (match) =>
                  `- [${match.productId}] ${match.name} (similarity ${match.similarity.toFixed(3)}): ${match.description}`,
              )
              .join("\n")}`;

      return {
        _meta: { cacheScope: "private" },
        content: [{ type: "text" as const, text }],
        structuredContent: { query, matches },
      };
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a policy document to the signed-in company, or replace its previous version, by splitting the text into one passage per non-empty, non-heading line (each rule) and embedding every passage with Workers AI through the AI binding. Admins only: a member's call returns a forbidden error. The document id is a short file-like identifier such as returns.md; the new version replaces all old passages for that document id in one transaction. Give the full text, one rule per line, up to 8000 characters and 100 rules. Use when an admin asks to load or update company policy rules; it never accepts a company id.",
      inputSchema: z
        .object({
          documentId: z
            .string()
            .trim()
            .min(1, "documentId is required.")
            .max(100, "documentId is too long; use at most 100 characters.")
            .regex(
              /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
              "Use a document id made of letters, numbers, dots, underscores or hyphens, such as returns.md.",
            )
            .describe("Short file-like id for the document, for example returns.md."),
          title: z
            .string()
            .trim()
            .min(1, "title cannot be empty when provided.")
            .max(200, "Keep the title under 200 characters.")
            .optional()
            .describe(
              "Human title of the document. When omitted, the first Markdown heading is used, then documentId.",
            ),
          content: z
            .string()
            .min(1, "content is required.")
            .max(100_000, "That document is too large to send; the limit is 8000 characters.")
            .describe(
              "Full document text, one rule per line. Empty lines, Markdown headings and horizontal rules are skipped but keep their line numbers.",
            ),
        })
        .strict(),
      outputSchema: z.object({
        documentId: z.string(),
        title: z.string(),
        passageCount: z.number().int(),
        lines: z
          .array(z.number().int())
          .describe("1-based line number of each saved rule, in order."),
        replacedExisting: z
          .boolean()
          .describe("True when an earlier version of this document was replaced."),
        updatedAt: z.string().describe("When the document was saved (ISO 8601, UTC)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      if (!tenant) return noIdentity();

      if (tenant.role !== "admin") {
        return errorResult(
          'Forbidden (403): only an admin of this company may add or replace policy documents. Your role is "member". Ask a company admin to update the policies.',
        );
      }

      if (input.content.length > MAX_POLICY_DOCUMENT_CHARS) {
        return errorResult(
          `That document is too large: it has ${input.content.length} characters, and the limit is ${MAX_POLICY_DOCUMENT_CHARS}. Split it into smaller policy documents; nothing was changed.`,
        );
      }

      const passages = splitPolicyPassages(input.content);
      if (passages.length === 0) {
        return errorResult(
          "That document has no rules to save. Put each rule on its own non-empty line; headings and blank lines are skipped. Nothing was changed.",
        );
      }
      if (passages.length > MAX_POLICY_PASSAGES) {
        return errorResult(
          `That document has ${passages.length} rules, and the limit is ${MAX_POLICY_PASSAGES} passages per document. Split it into smaller documents; nothing was changed.`,
        );
      }

      const documentId = input.documentId;
      const title = input.title ?? policyTitle(input.content, documentId);

      let embeddings: number[][];
      try {
        embeddings = await embedTexts(
          env,
          passages.map((passage) => passage.content),
        );
      } catch (error) {
        logEmbeddingFailure("add_policy_document", error);
        return errorResult(
          "Could not create embeddings for this policy document right now, so nothing was changed. Check the AI binding and try again once.",
        );
      }

      try {
        const saved = await forTenant({ env, tenant }, async (db) => {
          const existing = await db.query<{ existed: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM public.policy_documents
                WHERE org_id = $1 AND document_id = $2
             ) AS existed`,
            [tenant.orgId, documentId],
          );
          const replacedExisting = existing.rows[0]?.existed ?? false;

          const document = await db.query<{ updated_at: Date | string }>(
            `INSERT INTO public.policy_documents
               (org_id, document_id, title, updated_at, updated_by)
             VALUES ($1, $2, $3, now(), $4)
             ON CONFLICT (org_id, document_id) DO UPDATE
               SET title = EXCLUDED.title,
                   updated_at = now(),
                   updated_by = EXCLUDED.updated_by
             RETURNING updated_at`,
            [tenant.orgId, documentId, title, tenant.userId],
          );

          await db.query(
            "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
            [tenant.orgId, documentId],
          );
          await insertPassages(
            db,
            tenant.orgId,
            documentId,
            passages.map((passage, index) => ({
              ...passage,
              embedding: embeddings[index]!,
            })),
          );

          return {
            updatedAt: new Date(document.rows[0]!.updated_at).toISOString(),
            replacedExisting,
          };
        });

        const lines = passages.map((passage) => passage.line);
        return {
          content: [
            {
              type: "text" as const,
              text: `Saved policy document "${title}" (${documentId}) for this company: ${passages.length} passage(s) at line(s) ${lines.join(", ")}${
                saved.replacedExisting
                  ? ", replacing the previous version"
                  : ""
              }.`,
            },
          ],
          structuredContent: {
            documentId,
            title,
            passageCount: passages.length,
            lines,
            replacedExisting: saved.replacedExisting,
            updatedAt: saved.updatedAt,
          },
        };
      } catch (error) {
        logDbError("retrieval: add_policy_document failed", error);
        return errorResult(
          "Could not save the policy document right now. Nothing was changed; tell the user to try again once.",
        );
      }
    },
  );
}

type PassageWithEmbedding = {
  line: number;
  content: string;
  embedding: number[];
};

// Insert in small multi-row batches inside the caller's transaction. A failure
// anywhere rolls back the document row and its old passages too, so a document
// is never left half-replaced.
async function insertPassages(
  db: Db,
  orgId: string,
  documentId: string,
  passages: PassageWithEmbedding[],
) {
  const BATCH_SIZE = 20;
  for (let offset = 0; offset < passages.length; offset += BATCH_SIZE) {
    const batch = passages.slice(offset, offset + BATCH_SIZE);
    const placeholders: string[] = [];
    const parameters: unknown[] = [];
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
    await db.query(
      `INSERT INTO public.policy_passages
         (org_id, document_id, line, content, embedding)
       VALUES ${placeholders.join(", ")}`,
      parameters,
    );
  }
}
