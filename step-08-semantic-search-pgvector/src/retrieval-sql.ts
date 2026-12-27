/**
 * The search SQL, shared by the Worker tools and the local eval script.
 *
 * Both queries filter `org_id = $1` in their outer WHERE clause, and the
 * Worker runs them inside `forTenant()` with forced row-level security set to
 * the signed-in company. `$1` always comes from the verified tenant, never
 * from a tool argument. `<=>` is pgvector's cosine distance: smaller is
 * closer, so similarity is `1 - (embedding <=> $2::vector)`.
 *
 * find_products is hybrid: it orders an exact id or name match first, then a
 * product whose id, name or description contains one of the query's words,
 * then the nearest description by meaning. Product codes such as P-04 are
 * exact strings that search by words finds and embeddings can miss. The
 * question set in evals/product-codes.json shows the gain before hybrid is
 * kept.
 *
 * Self-contained so the scripts can import it directly with Node's type
 * stripping.
 */

export const SEARCH_POLICY_SQL = `
  SELECT pp.document_id,
         pd.title,
         pp.line,
         pp.content,
         (1 - (pp.embedding <=> $2::vector))::float8 AS similarity
    FROM public.policy_passages AS pp
    JOIN public.policy_documents AS pd
      ON pd.org_id = pp.org_id AND pd.document_id = pp.document_id
   WHERE pp.org_id = $1
   ORDER BY pp.embedding <=> $2::vector
   LIMIT $3`;

export const FIND_PRODUCTS_SQL = `
  SELECT p.product_id,
         p.name,
         p.description,
         (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
    FROM public.products AS p
    CROSS JOIN LATERAL (
      SELECT COALESCE(
               bool_or(
                 strpos(lower(p.product_id), term) > 0
                 OR strpos(lower(p.name), term) > 0
                 OR strpos(lower(COALESCE(p.description, '')), term) > 0
               ),
               false
             ) AS word_match
        FROM unnest($3::text[]) AS term
    ) AS words
   WHERE p.org_id = $1
     AND p.description IS NOT NULL
     AND p.description_embedding IS NOT NULL
   ORDER BY
     (lower(p.product_id) = ANY($3::text[])
       OR lower(p.name) = ANY($3::text[])) DESC,
     words.word_match DESC,
     p.description_embedding <=> $2::vector
   LIMIT $4`;

// Word-only baseline used to measure the three product-code questions before
// adding hybrid search. find_products does not call this query; the measured
// hybrid version is FIND_PRODUCTS_SQL above.
export const FIND_PRODUCTS_TEXT_SQL = `
  SELECT p.product_id,
         p.name,
         p.description
    FROM public.products AS p
   WHERE p.org_id = $1
     AND p.description IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM unnest($2::text[]) AS term
        WHERE strpos(lower(p.product_id), term) > 0
           OR strpos(lower(p.name), term) > 0
           OR strpos(lower(COALESCE(p.description, '')), term) > 0
     )
   ORDER BY p.product_id
   LIMIT $3`;
