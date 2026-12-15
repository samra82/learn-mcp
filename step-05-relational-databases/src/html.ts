/**
 * Minimal HTML escaping for values interpolated into the sign-in and consent
 * pages.
 *
 * The `oauth_query` the mcp() plugin puts in these pages is a signed query
 * string, so it is full of `&` separators and `=` signs. Writing it into an
 * attribute unescaped would let the browser decode parts of it as HTML
 * entities, and a crafted value could inject markup. Escape once, at the edge.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
