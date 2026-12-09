# Step 04: Auth notes

## Deployment

- MCP URL: https://learn-mcp-step-04.stockroomsamra.workers.dev/mcp
- Worker: `learn-mcp-step-04`
- Deployed version: `1f5c8339-1a39-402c-9ae9-81aaf164596f`
- `BETTER_AUTH_SECRET` is configured as a Wrangler secret. No secret values are recorded here.

## Smoke checks

Checked the deployed Worker after the latest deployment:

- `GET /health` returned `200`.
- `GET /.well-known/oauth-protected-resource/mcp` returned `200`.
- `GET /.well-known/oauth-authorization-server/api/auth` returned `200`.
- Unauthenticated `POST /mcp` returned `401` with a `WWW-Authenticate` challenge and CORS headers.
- `OPTIONS /mcp` returned `204` with CORS headers.

The Step 04 automated suite passed with 46 tests across 4 files, and `npm run typecheck` passed before deployment.

## Security notes

- OAuth token verification and redirect URI validation use Better Auth's OAuth implementation.
- CIMD fetches require HTTPS and an exact hostname allowlist (`chatgpt.com` and `claude.ai`). Redirect responses are not followed; `304 Not Modified` is allowed for conditional revalidation.
- Cloudflare Workers `fetch` does not expose the resolved peer IP for DNS pinning. Therefore, the CIMD fetcher cannot verify or pin the destination IP against DNS rebinding/private-address changes. The exact host allowlist and refusal to follow redirects reduce, but do not eliminate, that platform limitation.
- MCP CORS currently allows any origin (`Access-Control-Allow-Origin: *`) and does not allow credentialed requests. Bearer-token authentication is still required for protected MCP calls.


## Reflection

I learned about CIMD,DNS pinning,SSRF protection, cockies and how actually those are working in MCP server. The role of JWT tokens and how SSO tokens works.

Faced challenges implementing OAuth authentication, MCP integration, and secure CIMD/JWKS fetching. Debugged SSRF vulnerabilities, CORS handling, origin validation, and Cloudflare Workers DNS limitations while maintaining test coverage and type safety.

Next, I will learn more about Security Vulnerabilities  in depth 
