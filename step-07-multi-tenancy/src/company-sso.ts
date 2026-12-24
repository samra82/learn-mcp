/**
 * Per-company single sign-on admin page (`GET` and `POST /company-sso`).
 *
 * A company admin links their company's OIDC identity provider to the
 * organization, so staff who sign in through that provider land in the
 * company with the member role. Registration happens through this signed-in
 * browser page (not through any MCP tool), so `clientSecret` is never a form
 * field, never logged and never sent back to the browser: the SSO plugin's
 * discovery-based registration only needs `providerId`, `issuer` and `domain`.
 *
 * The page lists only companies the signed-in user is an admin of, and each
 * form posts to this same route with the chosen company's `organizationId`.
 * `auth.api.registerSSOProvider` re-checks admin membership itself, so a
 * tampered form can't register a provider for another company.
 */

import type { Auth } from "./auth";
import { organizationAdapter } from "./auth";
import { escapeHtml } from "./html";

type Viewer = {
  userId: string;
  email: string;
};

type Company = {
  orgId: string;
  name: string;
  slug: string;
  role: string;
};

type RegisteredProvider = {
  providerId: string;
  issuer: string;
  domain: string;
  organizationId: string | null;
};

function logError(message: string, error?: unknown) {
  const name = error instanceof Error ? error.name : undefined;
  console.error(name ? `${message} (${name})` : message);
}

function htmlResponse(html: string, status = 200, setCookies: string[] = []): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(html, { status, headers });
}

function renderPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, sans-serif; max-width: 700px; margin: 40px auto; padding: 24px; line-height: 1.5; }
    .form-group { margin-bottom: 16px; }
    label { display: block; margin-bottom: 6px; font-weight: 500; }
    input[type="text"], input[type="url"], input[type="email"], input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 16px; }
    button { width: 100%; padding: 12px; background: #2563eb; color: white; border: none; border-radius: 6px; font-size: 16px; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .hint { margin-top: 6px; font-size: 13px; color: #64748b; }
    .error { padding: 10px 12px; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; color: #991b1b; }
    .success { padding: 10px 12px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; color: #166534; }
    table { width: 100%; border-collapse: collapse; margin-top: 16px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; }
    th { font-weight: 600; color: #475569; }
    .company-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 16px; background: #f8fafc; }
    .company-card h3 { margin: 0 0 12px 0; font-size: 18px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 600px) { .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</body>
</html>`;
}

function renderSignInPrompt(invitationId?: string): string {
  const action = invitationId ? `/accept-invitation?id=${encodeURIComponent(invitationId)}` : "/login";
  return renderPage(
    "Sign in to link single sign-on",
    `<p>Sign in to this server as an admin before you can link a company's single sign-on provider.</p>
    <p class="hint">This page is only for company admins. It links your company's own OIDC identity provider so its staff can sign in with it.</p>
    <p><a href="${escapeHtml(action)}">Go to sign in</a></p>`,
  );
}

function viewerFromSession(session: {
  user: { id: string; email: string };
}): Viewer {
  return { userId: session.user.id, email: session.user.email };
}

/** Companies where the viewer is an admin (role column collapsed like company.ts). */
async function adminCompanies(db: D1Database, userId: string): Promise<Company[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS orgId, o.name AS name, o.slug AS slug, m.role AS role
         FROM member m
         JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?
         ORDER BY o.name COLLATE NOCASE, o.id`,
    )
    .bind(userId)
    .all<{ orgId: string; name: string; slug: string; role: string }>();
  return (results ?? [])
    .filter((row) => row.role === "admin")
    .map((row) => ({ orgId: row.orgId, name: row.name, slug: row.slug, role: row.role }));
}

/** SSO providers already linked to companies the viewer administers. */
async function registeredProviders(
  db: D1Database,
  orgIds: string[],
): Promise<RegisteredProvider[]> {
  if (orgIds.length === 0) return [];
  const placeholders = orgIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT providerId, issuer, domain, organizationId
         FROM ssoProvider
        WHERE organizationId IN (${placeholders})
        ORDER BY providerId`,
    )
    .bind(...orgIds)
    .all<{ providerId: string; issuer: string; domain: string; organizationId: string | null }>();
  return results ?? [];
}

export async function handleCompanySso(
  request: Request,
  options: { auth: Auth; env: { AUTH_DB: D1Database } },
): Promise<Response> {
  const { auth, env } = options;
  const url = new URL(request.url);

  if (request.method === "GET") {
    try {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return htmlResponse(renderSignInPrompt());
      }

      const viewer = viewerFromSession(session);
      const companies = await adminCompanies(env.AUTH_DB, viewer.userId);
      const providers = await registeredProviders(
        env.AUTH_DB,
        companies.map((company) => company.orgId),
      );

      const added = url.searchParams.get("added") === "true";
      const error = url.searchParams.get("error");

      const companyCards = companies
        .map(
          (company) => `
    <div class="company-card">
      <h3>${escapeHtml(company.name)} <span class="hint">(${escapeHtml(company.slug)})</span></h3>
      <p class="hint">You are an admin here. Link this company's OIDC identity provider.</p>
      <form method="POST" action="/company-sso">
        <input type="hidden" name="organizationId" value="${escapeHtml(company.orgId)}">
        <div class="form-group">
          <label for="providerId-${escapeHtml(company.orgId)}">Provider ID</label>
          <input type="text" id="providerId-${escapeHtml(company.orgId)}" name="providerId" required placeholder="e.g. stockroom-oidc" autocomplete="off">
          <div class="hint">A stable name for this provider, used in sign-in URLs. Reusing an existing ID is refused.</div>
        </div>
        <div class="form-group">
          <label for="issuer-${escapeHtml(company.orgId)}">Issuer URL</label>
          <input type="url" id="issuer-${escapeHtml(company.orgId)}" name="issuer" required placeholder="https://idp.company.example" autocomplete="off">
          <div class="hint">The identity provider's issuer. Its origin must be allowlisted in SSO_TRUSTED_ORIGINS for discovery and endpoints to be accepted.</div>
        </div>
        <div class="form-group">
          <label for="domain-${escapeHtml(company.orgId)}">Email domain</label>
          <input type="email" id="domain-${escapeHtml(company.orgId)}" name="domain" required placeholder="company.example" autocomplete="off">
          <div class="hint">Staff emails ending in this domain resolve to this provider at sign-in.</div>
        </div>
        <div class="grid">
          <div class="form-group">
            <label for="clientId-${escapeHtml(company.orgId)}">Client ID</label>
            <input type="text" id="clientId-${escapeHtml(company.orgId)}" name="clientId" required placeholder="from your identity provider" autocomplete="off">
            <div class="hint">The application (client) ID your identity provider issued to this server. Its redirect URI is <code>${escapeHtml(url.origin)}/api/auth/sso/callback/&lt;provider ID&gt;</code>.</div>
          </div>
          <div class="form-group">
            <label for="clientSecret-${escapeHtml(company.orgId)}">Client secret</label>
            <input type="password" id="clientSecret-${escapeHtml(company.orgId)}" name="clientSecret" placeholder="leave empty for a public client using PKCE" autocomplete="new-password">
            <div class="hint">Typed here, in your own browser. It is stored in the auth database, never logged and never shown again on this page.</div>
          </div>
        </div>
        <button type="submit">Link provider for ${escapeHtml(company.name)}</button>
      </form>
    </div>`,
        )
        .join("");

      const existing = providers
        .map(
          (p) => `
    <tr>
      <td>${escapeHtml(p.providerId)}</td>
      <td>${escapeHtml(p.issuer)}</td>
      <td>${escapeHtml(p.domain)}</td>
      <td>${escapeHtml(p.organizationId ?? "—")}</td>
    </tr>`,
        )
        .join("");

      return htmlResponse(
        renderPage(
          "Link single sign-on",
          `${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}${
            added
              ? `<p class="success" role="status">Provider linked.</p>`
              : ""
          }
  <p>Choose a company you are an admin of, then enter its OIDC identity provider's issuer, email domain and the client credentials it issued to this server. The server discovers the provider's endpoints from the issuer; the client secret you type here is stored in the auth database and never shown again.</p>
  ${companyCards || `<p class="hint">You are not an admin of any company yet, so there is nothing to link. Ask a company admin to link this company's provider.</p>`}
  <p class="hint">Already linked providers (provider ID, issuer, domain, linked company):</p>
  <table>
    <thead><tr><th>Provider ID</th><th>Issuer</th><th>Domain</th><th>Linked company</th></tr></thead>
    <tbody>${existing || `<tr><td colspan="4" class="hint">None yet.</td></tr>`}</tbody>
  </table>`,
        ),
      );
    } catch (error) {
      logError("company-sso: GET failed", error);
      return htmlResponse(
        renderPage(
          "Something went wrong",
          `<p class="error" role="alert">Could not load this page right now. Try again in a moment.</p>`,
        ),
        500,
      );
    }
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, POST" },
    });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    logError("company-sso: could not read the form", error);
    return htmlResponse(
      renderPage(
        "Bad request",
        `<p class="error" role="alert">The form could not be read. Go back and try again.</p>`,
      ),
      400,
    );
  }

  const providerId = String(form.get("providerId") ?? "").trim();
  const issuer = String(form.get("issuer") ?? "").trim();
  const domain = String(form.get("domain") ?? "").trim();
  const clientId = String(form.get("clientId") ?? "").trim();
  // The secret is only ever read here, put in the registration call, and
  // stored by Better Auth. It is never logged, echoed or re-rendered.
  const clientSecret = String(form.get("clientSecret") ?? "");
  const organizationId = String(form.get("organizationId") ?? "").trim();

  if (!providerId || !issuer || !domain || !clientId || !organizationId) {
    return htmlResponse(
      renderPage(
        "Missing fields",
        `<p class="error" role="alert">Provider ID, issuer, email domain, client ID and company are all required.</p>
        <p><a href="/company-sso">Go back</a></p>`,
      ),
      400,
    );
  }

  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return htmlResponse(renderSignInPrompt(), 401);
    }

    const viewer = viewerFromSession(session);
    const adapter = await organizationAdapter(auth);

    // Re-check admin membership of the target company before registering.
    const member = await adapter.findMemberByOrgId({
      userId: viewer.userId,
      organizationId,
    });
    if (!member) {
      return htmlResponse(
        renderPage(
          "Not a member of this company",
          `<p class="error" role="alert">You are not a member of company ${escapeHtml(organizationId)}, so you cannot link a provider for it.</p>
          <p><a href="/company-sso">Go back</a></p>`,
        ),
        403,
      );
    }
    const role = String(member.role ?? "");
    if (role !== "admin") {
      return htmlResponse(
        renderPage(
          "Admin only",
          `<p class="error" role="alert">Only an admin of ${escapeHtml(organizationId)} can link its single sign-on provider. Your role is ${escapeHtml(role)}.</p>
          <p><a href="/company-sso">Go back</a></p>`,
        ),
        403,
      );
    }

    const headers = new Headers(request.headers);
    headers.set("Content-Type", "application/json");
    headers.delete("Content-Length");

    const body = JSON.stringify({
      providerId,
      issuer,
      domain,
      organizationId,
      oidcConfig: clientSecret ? { clientId, clientSecret } : { clientId },
    });

    const response = await auth.handler(
      new Request(new URL("/api/auth/sso/register", request.url), {
        method: "POST",
        headers,
        body,
      }),
    );

    // Forward any Set-Cookie headers (session touch). The response body is not
    // rendered: it echoes the stored provider configuration, which includes
    // the client secret.
    const forwardHeaders = response.headers.getSetCookie();

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
        code?: string;
      };
      let message = "Could not link this provider.";
      if (payload.message) {
        const m = String(payload.message);
        if (
          m.includes("already exists") ||
          m.includes("reserved") ||
          m.includes("providerId")
        ) {
          message = "That provider ID is already in use or reserved. Choose another.";
        } else if (m.includes("trusted origin") || m.includes("untrusted")) {
          message =
            "The issuer's origin is not allowlisted for SSO discovery. Add it to SSO_TRUSTED_ORIGINS and try again, or check the issuer URL.";
        } else if (m.includes("discovery") || m.includes("issuer")) {
          message =
            "The server could not read the provider's discovery document at that issuer. Check the issuer URL, that it serves /.well-known/openid-configuration, and that its origin is in SSO_TRUSTED_ORIGINS.";
        } else {
          message = m;
        }
      }
      return htmlResponse(
        renderPage(
          "Could not link provider",
          `<p class="error" role="alert">${escapeHtml(message)}</p>
          <p><a href="/company-sso">Go back</a></p>`,
        ),
        response.status >= 400 && response.status < 500 ? response.status : 500,
        forwardHeaders,
      );
    }

    const redirectHeaders = new Headers({
      Location: "/company-sso?added=true",
    });
    for (const cookie of forwardHeaders) {
      redirectHeaders.append("Set-Cookie", cookie);
    }
    return new Response(null, { status: 303, headers: redirectHeaders });
  } catch (error) {
    logError("company-sso: POST failed", error);
    return htmlResponse(
      renderPage(
        "Something went wrong",
        `<p class="error" role="alert">Could not link the provider right now. Try again in a moment.</p>
        <p><a href="/company-sso">Go back</a></p>`,
      ),
      500,
    );
  }
}

/**
 * SSO sign-in entry (`POST /sso-signin`).
 *
 * The login page posts an email address and the signed OAuth query here. We
 * translate the form to JSON and call `auth.api.signInSSO`, which resolves the
 * company's OIDC provider (by email domain or provider) and returns the IdP's
 * authorization URL. The browser is redirected there, and after the IdP
 * callback the user lands on `/select-company` with the signed query so the
 * original MCP authorization can continue.
 *
 * `callbackURL` is `/select-company?oauth_query=<signed>`: after SSO sign-in
 * creates a session, the picker lets the user choose which company this
 * connection works in, and `/oauth2/continue` binds the token's `org_id` to it.
 */

export async function handleSsoSignin(
  request: Request,
  options: { auth: Auth },
): Promise<Response> {
  const { auth } = options;

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch (error) {
    logError("sso-signin: could not read the form", error);
    return htmlResponse(
      renderPage(
        "Bad request",
        `<p class="error" role="alert">The form could not be read. Go back and try again.</p>`,
      ),
      400,
    );
  }

  const email = String(form.get("email") ?? "").trim();
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!email) {
    return htmlResponse(
      renderPage(
        "Missing email",
        `<p class="error" role="alert">Enter your work email address.</p>
        <p><a href="/login">Go back</a></p>`,
      ),
      400,
    );
  }

  if (!oauthQuery) {
    // Without the signed authorization query there is nothing to resume after
    // the identity provider redirects back, so start over from the MCP client.
    return htmlResponse(
      renderPage(
        "Incomplete request",
        `<p class="error" role="alert">This sign-in needs the signed authorization request. Start the connection from your MCP app (Claude or ChatGPT) instead.</p>
        <p><a href="/login">Go to sign in</a></p>`,
      ),
      400,
    );
  }

  try {
    const headers = new Headers(request.headers);
    headers.set("Content-Type", "application/json");
    headers.delete("Content-Length");

    // After the identity provider redirects back, the picker shows the
    // companies this person belongs to. It expects the signed authorization
    // request as the raw query string, like every other post-login page.
    const callbackURL = new URL(`/select-company?${oauthQuery}`, request.url);

    const body = JSON.stringify({
      email,
      callbackURL: callbackURL.toString(),
    });

    const response = await auth.handler(
      new Request(new URL("/api/auth/sign-in/sso", request.url), {
        method: "POST",
        headers,
        body,
      }),
    );

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        message?: string;
      };
      return htmlResponse(
        renderPage(
          "Could not start single sign-on",
          `<p class="error" role="alert">${escapeHtml(
            payload?.message ?? "Check your email and try again.",
          )}</p>
          <p><a href="/login">Go back</a></p>`,
        ),
        response.status >= 400 && response.status < 500 ? response.status : 500,
      );
    }

    const result = (await response.json()) as {
      url?: string;
      redirect?: boolean;
    };
    if (!result.url) {
      return htmlResponse(
        renderPage(
          "No sign-in URL",
          `<p class="error" role="alert">The identity provider did not return a sign-in URL.</p>
          <p><a href="/login">Go back</a></p>`,
        ),
        500,
      );
    }

    return new Response(null, {
      status: 302,
      headers: { Location: result.url },
    });
  } catch (error) {
    logError("sso-signin: failed", error);
    return htmlResponse(
      renderPage(
        "Something went wrong",
        `<p class="error" role="alert">Could not start single sign-on right now. Try again in a moment.</p>
        <p><a href="/login">Go back</a></p>`,
      ),
      500,
    );
  }
}
