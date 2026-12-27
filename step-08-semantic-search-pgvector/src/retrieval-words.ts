/**
 * Turns a product search query into the words used beside embeddings.
 *
 * Codes such as `P-04` and names such as `Arabica` are exact strings that an
 * embeddings model can blur or miss, so find_products also searches for these
 * terms in product ids, names and descriptions (hybrid search). Keep hyphen,
 * dot and underscore inside a term so a product code stays one token.
 *
 * Self-contained so the Worker and the local product-code eval script import
 * the same tokenizer with Node's type stripping.
 */

export const PRODUCT_SEARCH_MAX_TERMS = 12;

// Common question words are left out so "Do you carry P-04?" searches on
// "p-04" rather than matching many descriptions on "carry" or "product".
const STOP_WORDS = new Set([
  "a", "about", "an", "and", "any", "are", "as", "at", "be", "by", "can",
  "carry", "do", "does", "find", "for", "from", "have", "i", "in", "is",
  "it", "item", "items", "looking", "me", "my", "need", "of", "on", "or",
  "our", "product", "products", "show", "stock", "tell", "that", "the",
  "this", "to", "want", "we", "what", "which", "with", "would", "you",
]);

export function productSearchTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const raw of words) {
    const term = raw.replace(/^[._-]+|[._-]+$/g, "");
    if (term.length < 2 || STOP_WORDS.has(term) || seen.has(term)) continue;
    seen.add(term);
    terms.push(term);
    if (terms.length >= PRODUCT_SEARCH_MAX_TERMS) break;
  }

  return terms;
}
