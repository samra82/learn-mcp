/**
 * Sign-in and sign-up page for the MCP server.
 *
 * The mcp() plugin redirects here when a client asks for authorization and the
 * browser has no session. The page is deliberately a plain HTML form: the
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
 */

import { escapeHtml } from "./html";

export function renderLoginPage(params: {
  oauthQuery: string; // the signed query from Better Auth, without "?"
  mode?: "signin" | "signup";
}): string {
  const { oauthQuery, mode = "signin" } = params;
  const isSignUp = mode === "signup";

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

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; max-width: 400px; margin: 60px auto; padding: 24px; }
    .form-group { margin-bottom: 16px; }
    label { display: block; margin-bottom: 6px; font-weight: 500; }
    input[type="text"], input[type="email"], input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 16px; }
    button { width: 100%; padding: 12px; background: #2563eb; color: white; border: none; border-radius: 6px; font-size: 16px; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .hint { margin-top: 6px; font-size: 13px; color: #64748b; }
    .footer { margin-top: 24px; text-align: center; color: #666; font-size: 14px; }
    a { color: #2563eb; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p>${isSignUp ? "Create an account to approve this connection." : "Enter your email and password to continue."}</p>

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
      <input type="email" id="email" name="email" required autocomplete="email">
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

  <hr style="margin: 24px 0; border: none; border-top: 1px solid #e2e8f0;">

  <h2>Sign in with single sign-on</h2>
  <p>If your company uses its own identity provider, enter your work email below. We'll send you to your company's sign-in page, and you'll be back here to choose which company to work in.</p>
  <form method="POST" action="/sso-signin">
    <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
    <div class="form-group">
      <label for="email">Work email</label>
      <input type="email" id="email" name="email" required autocomplete="email" placeholder="you@company.example">
      <div class="hint">Your company's admin must have linked its identity provider first (the /company-sso admin page).</div>
    </div>
    <button type="submit">Continue with single sign-on</button>
  </form>
  <p class="hint">No separate password is stored here: your company's identity provider confirms who you are, and you join that company as a member.</p>
</body>
</html>`;
}
