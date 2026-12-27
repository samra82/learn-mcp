# Step 08 notes: Search by Meaning with pgvector on Neon

Live server: https://learn-mcp-step-08.stockroomsamra.workers.dev/mcp
Route: On my own

## What I built and how to run it

Step 8 adds search by meaning to the step 7 multi-tenant sales server. It keeps policy passages and their embeddings in Neon, in the same database and under the same forced row-level security as the sales tables.

- `db/migrations/009_pgvector_retrieval.sql` enables pgvector, adds `policy_documents` and `policy_passages` (one row per rule, with its line number and a `vector(1024)` embedding), and adds `description` and `description_embedding` to `products`. Both policy tables carry `org_id`, forced RLS on `app.tenant_id`, and least-privilege grants for the connector role.
- `db/migrations/010_retrieval_vector_indexes.sql` adds HNSW indexes for cosine distance on `policy_passages.embedding` and `products.description_embedding`.
- `src/retrieval.ts` registers the tools:
  - `search_sales_policy` embeds the question, returns up to three passages for the signed-in company with document, line and similarity, and returns `abstained: true` below the threshold.
  - `find_products` returns up to five products by meaning from their descriptions, with exact product-code/name and word matches ranked first (hybrid search).
  - `add_policy_document` is admin-only: it splits one document into one passage per rule, embeds the rules through Workers AI, and replaces the previous version of that document in one transaction.
- `src/retrieval-config.ts` holds the shared threshold (`0.5`), top-k (`3`) and product limit (`5`). `src/retrieval-sql.ts` holds the SQL and `src/retrieval-words.ts` extracts query words for hybrid product search.
- `src/embeddings.ts` calls `@cf/baai/bge-m3` (1,024 dimensions) through the `AI` binding. `src/test-embedder.ts` is the deterministic embedder used by tests and CI.
- `policies/demo-stockroom/` and `policies/demo-harbor/` hold each company's discounts, returns and credit-terms documents.
- `evals/retrieval.json` has 12 questions (six per company: five answerable with the expected document and line, one that must abstain). `evals/product-codes.json` has three product-code questions.
- `scripts/embed.mjs` loads policy documents and product descriptions and fills their embeddings. `scripts/seed.mjs` now copies product descriptions and embeddings too, so seeded companies can use `find_products`.
- `.github/workflows/step-08-retrieval.yml` runs the retrieval and product-code evaluations with `EMBEDDING_PROVIDER=test` and fails if found-in-top-three or abstention accuracy drops.

Commands, from inside `step-08-semantic-search-pgvector/`:

```bash
npm install
npm run db:migrate:all      # apply migrations to the shared database and dedicated enterprise database
npm run embed               # load/embed policy passages and product descriptions
npm run eval:retrieval      # retrieval question set
npm run eval:product-codes  # hybrid vs semantic product-code check
npm run typecheck
npm test
npm run dev                 # local Worker
npm run deploy              # cf deploy
```

## My decisions

- **Threshold: `0.5` cosine similarity.** With the real `bge-m3` model the answerable questions scored 0.751–0.864 and the off-topic questions scored 0.462–0.475, so 0.5 sits between them with margin. With the deterministic test embedder the answerable questions scored at least 0.617 and off-topic at most 0.143, so the same threshold works in CI.
- **Hybrid product search was justified by the question set.** On `evals/product-codes.json`, semantic-only search got 0 of 3 product-code questions right (codes like `P-04` are exact strings embeddings miss), while hybrid search got 3 of 3. I therefore kept `find_products` hybrid.
- **Every query is tenant-scoped twice.** Tools read the company only from the verified token through `tenant.orgId`; no tool accepts a company id, user id or SQL. Each query runs through `forTenant()` with `app.tenant_id` set for forced RLS, and the outer SQL also filters `org_id = $1`.
- **One transaction for policy replacement.** `add_policy_document` checks the admin role, character limit (8,000) and passage limit (100) before embedding anything, then replaces the document row and all its passages inside one transaction. Members get a clear forbidden error; oversized, empty or failed-embedding documents change nothing.
- **Separate Neon branch for this step.** The `step-08` branch keeps this step's migrations and test data from affecting earlier steps that are still deployable.
- **Remembered accounts on `/login` (extra fix).** The login page now keeps an HttpOnly `stockroom_accounts` cookie with up to five recently successful sign-ins (name, email and optional profile image), newest first, and shows them as account cards with a **Last used** badge and prefilled email. A failed sign-in leaves the list unchanged, and the server still verifies credentials on every sign-in.

## Retrieval evaluation

Recorded from `npm run eval:retrieval` against the real `bge-m3` embeddings:

- **Found in the top three:** 10 of 10 answerable questions (100%)
- **Correct abstentions:** 2 of 2 off-topic questions (100%)
- **Threshold chosen:** `0.5` cosine similarity
- **Similarity scores on real model:** answerable 0.751–0.864; off-topic 0.462–0.475
- **Deterministic test embedder (CI):** answerable at least 0.617; off-topic at most 0.143
- **Product-code evaluation:** hybrid 3/3 vs semantic-only 0/3

## Tenant isolation

- `policy_documents`, `policy_passages` and `products` all carry `org_id`. The policy tables have `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` with `USING` and `WITH CHECK` policies on `current_setting('app.tenant_id', true)`.
- The connector role has only `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the policy tables; `TRUNCATE` is revoked because RLS does not cover it.
- Every search runs through `forTenant()` and also filters `org_id = $1` in its outer `WHERE`, using the verified tenant id.
- `test/retrieval.spec.ts` includes a cross-tenant test proving one company's `search_sales_policy` never returns another company's passage, plus tests for `find_products`, abstention, member refusal, document validation, line numbers and replacing a document.

## Tests and deployment

- `npm run typecheck` passes.
- `npm test`: **137 tests passed** across 11 files.
- `npm run eval:retrieval`: 10/10 found in top three, 2/2 correct abstentions.
- `npm run eval:product-codes`: hybrid 3/3 vs semantic 0/3.
- Deployed as `learn-mcp-step-08` at `https://learn-mcp-step-08.stockroomsamra.workers.dev/mcp`.
- Migration tests and data checks ran against the `step-08` Neon branch and the dedicated enterprise database.
- My seeded companies use the full demo datasets: 4 categories, 8 customers, 11 products with descriptions and embeddings, 25 orders, 77 order items, and 3 policy documents (12 passages). One uses the demo-stockroom rules (10% standard discount, 30-day returns) and the other uses demo-harbor rules (5% standard discount, 14-day returns).

## Client testing

Screenshots are saved in this folder:

- `claude.png` — cited policy answers for a new retail customer discount and unopened-item returns, an abstention on paid parental leave, and a `find_products` search for something cold to serve with drinks.
- `chatgpt.png` — cited policy answers for a new retail customer discount and unopened-item returns, an abstention on paid parental leave, and a product search for cold drinks.

Both clients returned document-and-line citations for policy answers, abstained plainly when the policies did not cover the question, and found products by meaning.


## Reflection

- What I learned: how semantic search works with embeddings, cosine distance, pgvector, a similarity threshold and abstaining, and how retrieval stays tenant-isolated under the same row-level security as the sales data.
- What was hard, and how I got past it: tuning the threshold without breaking CI or making off-topic questions pass, and dealing with repeated sign-in/company creation while testing clients; I used the measured bge-m3 scores and the deterministic test embedder to choose 0.5, and added remembered-account sign-in so reconnecting is easier.
- What I will learn next on my own: how vector indexes like HNSW behave on larger tables, how to read `EXPLAIN` plans for vector searches, and how to evaluate retrieval changes more deeply.
