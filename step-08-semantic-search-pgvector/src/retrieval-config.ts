/**
 * Retrieval settings shared by the Worker tools and the local eval script.
 *
 * The threshold is cosine similarity (1 - distance), measured on the fixed
 * question set in `evals/retrieval.json`. A passage at or above it is offered
 * as a citation; below it, search_sales_policy abstains. Keep this file free
 * of imports so the scripts can import it directly with Node's type stripping.
 */

/** How many nearest passages or products a search returns. */
export const RETRIEVAL_TOP_K = 3;

/**
 * Lowest cosine similarity accepted as a policy match. Tuned on
 * `evals/retrieval.json`: answerable questions must find their passage in the
 * top three, and off-topic questions must score below this on both the real
 * bge-m3 model and the deterministic test embedder.
 *
 * With bge-m3 on Workers AI, answerable questions score 0.751-0.864 and
 * off-topic questions score 0.462-0.475; 0.5 sits between them with margin.
 * With the deterministic test embedder (CI), answerable questions score
 * 0.535-0.833 and off-topic questions score at most 0.158, so 0.5 passes
 * there too.
 */
export const SIMILARITY_THRESHOLD = 0.5;

/** Default number of products find_products returns. */
export const PRODUCT_SEARCH_LIMIT = 5;
