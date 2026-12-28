/**
 * Consent page for the MCP server.
 *
 * The mcp() plugin redirects here after sign-in for clients that need the
 * user's approval. We show which app is asking and for which scopes, then post
 * the decision back to `/consent`.
 *
 * The page is built from the signed authorization query in the URL. The
 * display is cosmetic: Better Auth verifies the signature and re-reads the
 * real client and scopes when we submit the decision, so a tampered page can
 * annoy the user but cannot grant extra access.
 */

import { escapeHtml } from "./html";

export function renderConsentPage(params: {
  oauthQuery: string; // the signed query from Better Auth, without "?"
  clientName: string;
  clientId: string; // the client_id (a CIMD URL or a registered client id)
  scopes: string[];
  logoUrl?: string;
}): string {
  const { oauthQuery, clientName, clientId, scopes, logoUrl } = params;

  // Show where the client came from, which is more useful than a bare id.
  let clientHost = clientId;
  try {
    clientHost = new URL(clientId).hostname;
  } catch {
    // Not a URL (a dynamically registered client id), so show it as-is.
  }

  const scopeDescriptions: Record<string, string> = {
    "mcp:tools": "Use this server's tools, including your company's sales data",
    openid: "Access your basic profile information",
    profile: "Access your profile details (name, avatar, etc.)",
    email: "Access your email address",
    offline_access: "Stay connected while you are not actively using the app",
  };

  const scopeItems = scopes
    .map((scope) => {
      const description = scopeDescriptions[scope] ?? "A permission this server defined";
      return `
      <div class="scope-item">
        <span class="scope-name">${escapeHtml(scope)}</span>
        <span class="scope-desc">${escapeHtml(description)}</span>
      </div>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorize ${escapeHtml(clientName)} - Stockroom MCP</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 60px auto; padding: 24px; }
    .client-info { display: flex; align-items: center; gap: 16px; padding: 16px; background: #f8fafc; border-radius: 8px; margin-bottom: 24px; }
    .client-logo { width: 48px; height: 48px; border-radius: 8px; background: #e2e8f0; display: flex; align-items: center; justify-content: center; font-weight: 600; color: #475569; }
    .client-name { font-size: 18px; font-weight: 600; }
    .client-id { font-size: 13px; color: #64748b; word-break: break-all; }
    .scopes { margin-bottom: 24px; }
    .scope-item { display: flex; align-items: center; gap: 12px; padding: 10px 12px; background: #f1f5f9; border-radius: 6px; margin-bottom: 8px; }
    .scope-name { font-family: monospace; font-size: 14px; color: #334155; }
    .scope-desc { font-size: 13px; color: #64748b; flex: 1; }
    .btn-group { display: flex; gap: 12px; }
    button { flex: 1; padding: 12px; border: none; border-radius: 6px; font-size: 16px; cursor: pointer; }
    .btn-allow { background: #2563eb; color: white; }
    .btn-allow:hover { background: #1d4ed8; }
    .btn-deny { background: #f1f5f9; color: #334155; }
    .btn-deny:hover { background: #e2e8f0; }
    .warning { font-size: 13px; color: #64748b; margin-top: 16px; }
  </style>
</head>
<body>
  <h1>Authorize application</h1>
  <p><strong>${escapeHtml(clientName)}</strong> wants to access your Stockroom account.</p>

  <div class="client-info">
    ${
      logoUrl
        ? `<img src="${escapeHtml(logoUrl)}" alt="" class="client-logo" style="width:48px;height:48px;object-fit:cover;border-radius:8px;">`
        : `<div class="client-logo">${escapeHtml(clientName.charAt(0).toUpperCase())}</div>`
    }
    <div>
      <div class="client-name">${escapeHtml(clientName)}</div>
      <div class="client-id">${escapeHtml(clientHost)}</div>
    </div>
  </div>

  <div class="scopes">
    <strong>Requested permissions:</strong>
    ${scopeItems}
  </div>

  <form method="POST" action="/consent">
    <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
    <div class="btn-group">
      <button type="submit" name="consent" value="allow" class="btn-allow">Allow</button>
      <button type="submit" name="consent" value="deny" class="btn-deny">Deny</button>
    </div>
  </form>

  <p class="warning">
    You can revoke this authorization at any time by disconnecting the app.
    Only authorize applications you trust.
  </p>
</body>
</html>`;
}
