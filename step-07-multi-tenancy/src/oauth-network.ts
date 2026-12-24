import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const ALLOWED_CIMD_HOSTS = new Set(["chatgpt.com", "claude.ai"]);

/**
 * Workers-safe transport for CIMD (Client ID Metadata Documents).
 *
 * The host allowlist limits metadata requests to the supported clients. The
 * standard Workers `fetch` API does not expose the connected peer address, so
 * this transport cannot pin DNS results for those trusted hostnames.
 *
 * 1. Rejects local-only names and special-use IP literals before fetching
 * 2. Refuses redirects (301, 302, 303, 307, 308) but allows 304 Not Modified
 *    for cache revalidation (If-None-Match / If-Modified-Since)
 * 3. Enforces a 5-second timeout
 *
 * DNS for the allowlisted hosts remains trusted and platform-managed. Adding
 * arbitrary hosts requires a transport that can resolve once and pin the
 * approved public address for the connection.
 *
 * This transport is used by @better-auth/cimd for fetching client metadata documents
 * and discovery-owned resources (jwks_uri).
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());

  // CIMD requires HTTPS
  if (url.protocol !== "https:") {
    throw new Error("CIMD transport: only HTTPS URLs are allowed");
  }

  if (isSpecialUseHostname(url.hostname)) {
    throw new Error("CIMD transport: special-use hostnames are not allowed");
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!ALLOWED_CIMD_HOSTS.has(hostname)) {
    throw new Error("CIMD transport: hostname is not on the trusted client allowlist");
  }

  // Prepare abort controller with timeout
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
      // Workers fetch supports "manual" redirect mode since 2023
      // This prevents automatic redirect following
      redirect: "manual",
    });

    // Reject redirects (301, 302, 303, 307, 308)
    // Allow 304 Not Modified for cache revalidation
    if (
      [301, 302, 303, 307, 308].includes(response.status)
    ) {
      throw new Error(`CIMD transport: redirect refused (${response.status})`);
    }

    // Note: On Workers, we cannot verify the connected IP address matches
    // the resolved DNS because the fetch API doesn't expose the peer address.
    // This is a known limitation. The transport still provides value by:
    // - Enforcing HTTPS
    // - Refusing redirects
    // - Applying timeout
    // - Rejecting special-use hostnames before the request (above)

    return response;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("CIMD transport: request timeout (5s)");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Rejects local-only names and IP literals that are not globally routable.
 * Domain names that resolve to private IPs remain a platform limitation.
 */
export function isSpecialUseHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");

  // Local-only names must not be used for client metadata or JWKS.
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    normalized.endsWith(".home.arpa")
  ) {
    return true;
  }

  // Reject IPv6 literals rather than risk missing a special-use range.
  if (normalized.startsWith("[") && normalized.endsWith("]")) return true;

  // URL canonicalization also converts alternate IPv4 forms (such as integer
  // and shortened addresses) to dotted decimal before this check.
  const ipv4Match = normalized.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4Match) {
    const [, a, b, c, d] = ipv4Match.map(Number);
    if ([a, b, c, d].some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
      return true;
    }

    // Non-global, documentation, benchmarking and special-purpose IPv4 blocks.
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }

  return false;
}