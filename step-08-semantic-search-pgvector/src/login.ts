/**
 * Sign-in and sign-up page for the MCP server.
 *
 * The mcp() plugin redirects here when a client asks for authorization and the
 * browser has no session. The page is deliberately plain HTML and CSS: the
 * bootcamp is about the OAuth wiring, not a front-end framework.
 *
 * Two details matter for the flow to work:
 *
 * - The hidden `oauth_query` field holds the *whole* query string of this page
 *   (client_id, redirect_uri, scope, code_challenge, sig, ...), not one
 *   parameter. Better Auth reads it, verifies the signature, and after a
 *   successful sign-in continues the authorization request automatically.
 * - Sign-up is a mode of the same page, because the sign-up endpoint is
 *   POST-only: a plain link to /api/auth/sign-up/email would return a 404.
 *
 * Recent successful sign-ins are shown as account cards (from an HttpOnly
 * cookie): avatar, name, email, and "Last used" on the newest. The newest
 * account's email is also prefilled in the email box.
 */

import { escapeHtml } from "./html";
import type { SavedAccount } from "./login-accounts";

function initialsFor(account: SavedAccount): string {
  const parts = account.name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0].charAt(0)}${parts[1].charAt(0)}`.toUpperCase();
  }
  const first = parts[0] ?? account.email;
  return first.slice(0, 2).toUpperCase() || "?";
}

export function renderLoginPage(params: {
  oauthQuery: string; // the signed query from Better Auth, without "?"
  mode?: "signin" | "signup";
  accounts?: SavedAccount[];
  prefillEmail?: string;
}): string {
  const { oauthQuery, mode = "signin", accounts = [] } = params;
  const isSignUp = mode === "signup";
  const prefillEmail =
    params.prefillEmail ?? (isSignUp ? "" : (accounts[0]?.email ?? ""));

  const action = isSignUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
  const title = isSignUp ? "Create your Stockroom account" : "Sign in to Stockroom";
  const submit = isSignUp ? "Create account" : "Sign in";
  const switchMode = isSignUp ? "signin" : "signup";
  const switchText = isSignUp
    ? "Already have an account? <a href=\"oauth_switch_placeholder\">Sign in</a>"
    : "Don't have an account? <a href=\"oauth_switch_placeholder\">Sign up</a>";

  // Keep the signed query intact, and put the mode after it.
  const switchHref = `/login?${oauthQuery}${oauthQuery ? "&" : ""}mode=${switchMode}`;
  const switchLink = switchText.replace("oauth_switch_placeholder", escapeHtml(switchHref));

  const accountCards = accounts
    .map((account, index) => {
      const href = `/login?${oauthQuery}${oauthQuery ? "&" : ""}mode=signin&account=${index}`;
      const avatar = account.image
        ? `<img class="avatar-image" src="${escapeHtml(account.image)}" alt="">`
        : `<span class="avatar-initials">${escapeHtml(initialsFor(account))}</span>`;
      const badge =
        index === 0
          ? '<span class="last-used">Last used</span>'
          : '<span class="chevron" aria-hidden="true">›</span>';
      return `<a class="account-card" href="${escapeHtml(href)}">
        <span class="avatar" aria-hidden="true">${avatar}</span>
        <span class="account-info">
          <span class="account-name">${escapeHtml(account.name)}</span>
          <span class="account-email">${escapeHtml(account.email)}</span>
        </span>
        ${badge}
      </a>`;
    })
    .join("");
  const savedAccounts =
    !isSignUp && accounts.length > 0
      ? `<div class="account-chooser">
      <p class="chooser-title">Choose an account</p>
      ${accountCards}
      <div class="divider"><span>or use another email</span></div>
    </div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 440px; margin: 48px auto; padding: 24px; color: #0f172a; background: #f8fafc; }
    .panel { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06); }
    h1 { margin: 0 0 8px; font-size: 22px; }
    h2 { margin: 0 0 8px; font-size: 16px; }
    p { line-height: 1.5; }
    .form-group { margin-bottom: 16px; }
    label { display: block; margin-bottom: 6px; font-weight: 500; }
    input[type="text"], input[type="email"], input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 16px; }
    input[type="text"]:focus, input[type="email"]:focus, input[type="password"]:focus { outline: 2px solid #bfdbfe; border-color: #2563eb; }
    button { width: 100%; padding: 12px; background: #2563eb; color: white; border: none; border-radius: 8px; font-size: 16px; font-weight: 500; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .account-chooser { margin: 20px 0 4px; }
    .chooser-title { margin: 0 0 10px; font-size: 13px; font-weight: 600; color: #475569; }
    .account-card { display: flex; align-items: center; gap: 12px; margin: 8px 0; padding: 12px; border: 1px solid #e2e8f0; border-radius: 10px; color: inherit; text-decoration: none; transition: border-color 0.15s, background 0.15s; }
    .account-card:hover { border-color: #93c5fd; background: #f8fafc; }
    .avatar { display: inline-flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 999px; background: #dbeafe; color: #1d4ed8; font-weight: 600; flex: 0 0 auto; overflow: hidden; }
    .avatar-initials { font-size: 14px; }
    .avatar-image { width: 100%; height: 100%; object-fit: cover; }
    .account-info { display: flex; flex-direction: column; min-width: 0; flex: 1; }
    .account-name { font-weight: 600; color: #0f172a; }
    .account-email { font-size: 13px; color: #64748b; overflow-wrap: anywhere; }
    .last-used { padding: 3px 8px; border-radius: 999px; background: #e0f2fe; color: #0369a1; font-size: 12px; font-weight: 600; white-space: nowrap; }
    .chevron { color: #94a3b8; font-size: 20px; line-height: 1; }
    .divider { display: flex; align-items: center; gap: 10px; margin: 18px 0; color: #94a3b8; font-size: 13px; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: #e2e8f0; }
    .hint { margin-top: 6px; font-size: 13px; color: #64748b; }
    .footer { margin-top: 20px; text-align: center; color: #666; font-size: 14px; }
    a { color: #2563eb; }
    hr { margin: 24px 0; border: none; border-top: 1px solid #e2e8f0; }
  </style>
</head>
<body>
  <div class="panel">
    <h1>${title}</h1>
    <p>${isSignUp ? "Create an account to approve this connection." : "Enter your email and password to continue."}</p>
    ${savedAccounts}

    <form method="POST" action="${action}">
      <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
      ${
        isSignUp
          ? `<div class="form-group">
        <label for="name">Your name</label>
        <input type="text" id="name" name="name" required autocomplete="name">
        <div class="hint">We create a personal company for you with this name.</div>
      </div>`
          : ""
      }
      <div class="form-group">
        <label for="email">Email</label>
        <input type="email" id="email" name="email" required autocomplete="username" value="${escapeHtml(prefillEmail)}">
      </div>
      <div class="form-group">
        <label for="password">Password</label>
        <input type="password" id="password" name="password" required minlength="8" autocomplete="${isSignUp ? "new-password" : "current-password"}">
      </div>
      <button type="submit">${submit}</button>
    </form>

    <div class="footer">
      <p>${switchLink}</p>
    </div>

    <hr>

    <h2>Sign in with single sign-on</h2>
    <p>If your company uses its own identity provider, enter your work email below. We'll send you to your company's sign-in page, and you'll be back here to choose which company to work in.</p>
    <form method="POST" action="/sso-signin">
      <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
      <div class="form-group">
        <label for="sso-email">Work email</label>
        <input type="email" id="sso-email" name="email" required autocomplete="email" placeholder="you@company.example">
        <div class="hint">Your company's admin must have linked its identity provider first (the /company-sso admin page).</div>
      </div>
      <button type="submit">Continue with single sign-on</button>
    </form>
    <p class="hint">No separate password is stored here: your company's identity provider confirms who you are, and you join that company as a member.</p>
  </div>
</body>
</html>`;
}
