/**
 * Company picker page (`GET` and `POST /select-company`).
 *
 * After sign-in, the OAuth provider's `postLogin` hook sends a user who
 * belongs to more than one company here. The page lists only *their* companies
 * (never every company on the server), and their choice is bound to this
 * connection's OAuth token:
 *
 * 1. The page shows the signed authorization request (signed by Better Auth) as
 *    a hidden `oauth_query` field.
 * 2. Picking a company re-verifies membership in D1, stores the choice as the
 *    browser session's active organization, then posts
 *    `{ postLogin: true, oauth_query }` to `/api/auth/oauth2/continue`.
 * 3. `continue` re-runs authorization with `isPostLoginContinuation: true`,
 *    and the token's `org_id` (via `consentReferenceId` → `referenceId` →
 *    `customAccessTokenClaims`) becomes the chosen company.
 *
 * One token = one company. To work in another company the user reconnects and
 * picks again; there is no switch-company tool.
 */

import type { Auth } from "./auth";
import { escapeHtml } from "./html";

type Viewer = {
  userId: string;
  email: string;
};

type Company = {
  orgId: string;
  name: string;
  role: string;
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
  // `Set-Cookie` may repeat, so append rather than merge.
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(html, { status, headers });
}

/**
 * Fold `Set-Cookie` values into a `Cookie` request header.
 *
 * Better Auth refreshes the session and session-data cookies when the active
 * organization changes. The follow-up call must see the refreshed values, so
 * the new ones replace the same-named cookies from the browser.
 */
function mergeCookies(base: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  const remember = (pair: string) => {
    const eq = pair.indexOf("=");
    if (eq < 0) return;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1));
  };
  for (const part of base.split(";")) {
    if (part.trim()) remember(part.trim());
  }
  for (const cookie of setCookies) {
    const pair = cookie.split(";")[0];
    if (pair) remember(pair.trim());
  }
  return Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ");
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
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 60px auto; padding: 24px; line-height: 1.5; }
    .form-group { margin-bottom: 16px; }
    label { display: block; margin-bottom: 6px; font-weight: 500; }
    input[type="radio"] { margin-right: 8px; }
    .option { margin: 10px 0; padding: 12px; border: 1px solid #e2e8f0; border-radius: 6px; cursor: pointer; }
    .option input[type="radio"] { accent-color: #2563eb; }
    .option strong { color: #2563eb; }
    button { width: 100%; padding: 12px; background: #2563eb; color: white; border: none; border-radius: 6px; font-size: 16px; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    .hint { margin-top: 6px; font-size: 13px; color: #64748b; }
    .error { padding: 10px 12px; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; color: #991b1b; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
</body>
</html>`;
}

function viewerFromSession(session: {
  user: { id: string; email: string };
}): Viewer {
  return { userId: session.user.id, email: session.user.email };
}

/** Every company the viewer belongs to, with their role in each. */
async function userCompanies(db: D1Database, userId: string): Promise<Company[]> {
  const { results } = await db
    .prepare(
      `SELECT o.id AS orgId, o.name AS name, m.role AS role
         FROM member m
         JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ?
         ORDER BY o.name COLLATE NOCASE, o.id`,
    )
    .bind(userId)
    .all<{ orgId: string; name: string; role: string }>();
  return results ?? [];
}

export async function handlePicker(
  request: Request,
  options: { auth: Auth; env: { AUTH_DB: D1Database } },
): Promise<Response> {
  const { auth, env } = options;
  const url = new URL(request.url);

  if (request.method === "GET") {
    // The OAuth provider sends the post-login page here with the signed
    // authorization request as the raw query string
    // (`/select-company?client_id=...&sig=...`), the same way the login and
    // consent pages receive it. Keep all of it.
    const oauthQuery = url.search.slice(1);
    if (!oauthQuery) {
      return htmlResponse(
        renderPage(
          "Incomplete request",
          `<p class="error" role="alert">This page needs the signed authorization request. Start the connection from your MCP app (Claude or ChatGPT) instead.</p>
          <p><a href="/login">Go to sign in</a></p>`,
        ),
        400,
      );
    }

    try {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        // Send the viewer to sign in, carrying the signed authorization
        // request so the flow can resume afterwards. The login page treats the
        // whole query string as that request, so hand it over unchanged.
        const loginUrl = new URL("/login", request.url);
        loginUrl.search = `?${oauthQuery}`;
        return new Response(null, {
          status: 303,
          headers: { Location: loginUrl.toString() },
        });
      }

      const viewer = viewerFromSession(session);
      const companies = await userCompanies(env.AUTH_DB, viewer.userId);

      if (companies.length === 0) {
        return htmlResponse(
          renderPage(
            "No company to work in",
            `<p>You do not belong to any company yet. Ask a company admin to invite you, or sign up to create your own company.</p>
            <p><a href="/login">Go to sign in</a></p>`,
          ),
        );
      }

      const optionsHtml = companies
        .map(
          (company) => `
    <div class="option">
      <label>
        <input type="radio" name="organizationId" value="${escapeHtml(company.orgId)}" required>
        <strong>${escapeHtml(company.name)}</strong> — ${escapeHtml(company.role)}
      </label>
      <div class="hint">Company ${escapeHtml(company.orgId)}</div>
    </div>`,
        )
        .join("");

      return htmlResponse(
        renderPage(
          "Choose your company",
          `<p>You belong to more than one company. Pick the one this connection (for example Claude or ChatGPT) will work in.</p>
          <p class="hint">One connection = one company. To work in another, disconnect and reconnect and pick that company.</p>
          <form method="POST" action="/select-company">
            <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
            ${optionsHtml}
            <button type="submit">Continue with this company</button>
          </form>`,
        ),
      );
    } catch (error) {
      logError("picker: GET failed", error);
      return htmlResponse(
        renderPage(
          "Something went wrong",
          `<p class="error" role="alert">Could not load the company picker right now. Try again in a moment.</p>`,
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
    logError("picker: could not read the form", error);
    return htmlResponse(
      renderPage(
        "Bad request",
        `<p class="error" role="alert">The form could not be read. Go back and try again.</p>`,
      ),
      400,
    );
  }

  const organizationId = String(form.get("organizationId") ?? "").trim();
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!organizationId || !oauthQuery) {
    return htmlResponse(
      renderPage(
        "Missing choice",
        `<p class="error" role="alert">Choose a company and try again.</p>
        <p><a href="/select-company?${escapeHtml(oauthQuery)}">Go back</a></p>`,
      ),
      400,
    );
  }

  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return htmlResponse(
        renderPage(
          "Sign in to choose",
          `<p class="error" role="alert">Sign in to this server before choosing a company.</p>
          <p><a href="/login">Go to sign in</a></p>`,
        ),
        401,
      );
    }

    const viewer = viewerFromSession(session);

    // Re-check membership of the chosen company right now. A stale picker page
    // must not bind a token to a company the user no longer belongs to.
    const { results } = await env.AUTH_DB.prepare(
      "SELECT 1 FROM member WHERE organizationId = ? AND userId = ? LIMIT 1",
    )
      .bind(organizationId, viewer.userId)
      .all<{ one: number }>();
    if (!(results ?? []).length) {
      return htmlResponse(
        renderPage(
          "Not a member of that company",
          `<p class="error" role="alert">You are not a member of company ${escapeHtml(organizationId)}. Choose one of your own companies.</p>
          <p><a href="/select-company?${escapeHtml(oauthQuery)}">Go back</a></p>`,
        ),
        403,
      );
    }

    // Remember the choice as this browser session's active organization.
    // The organization plugin stores it on the session row and refreshes the
    // session cookies, so call through `auth.handler`: `auth.api` returns only
    // the organization object, and we need the `Set-Cookie` headers.
    // Forward the browser's `Origin`, which Better Auth checks against
    // `trustedOrigins`; the request URL's own origin can differ (localhost).
    const origin = request.headers.get("origin") ?? new URL(request.url).origin;
    const activeResponse = await auth.handler(
      new Request(new URL("/api/auth/organization/set-active", request.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: request.headers.get("cookie") ?? "",
          Origin: origin,
        },
        body: JSON.stringify({ organizationId }),
      }),
    );

    const activeCookies = activeResponse.headers.getSetCookie();

    if (!activeResponse.ok) {
      const payload = (await activeResponse.json().catch(() => ({}))) as {
        message?: string;
      };
      return htmlResponse(
        renderPage(
          "Could not remember that choice",
          `<p class="error" role="alert">${escapeHtml(
            payload?.message ?? "Your choice could not be saved. Try again.",
          )}</p>
          <p><a href="/select-company?${escapeHtml(oauthQuery)}">Go back</a></p>`,
        ),
        activeResponse.status >= 400 && activeResponse.status < 500
          ? activeResponse.status
          : 500,
        activeCookies,
      );
    }

    // Resume the OAuth authorization with the chosen company bound as the
    // active organization. The continue endpoint re-runs authorize with
    // isPostLoginContinuation: true, and the token's org_id follows.
    const continueResponse = await auth.handler(
      new Request(new URL("/api/auth/oauth2/continue", request.url), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: mergeCookies(request.headers.get("cookie") ?? "", activeCookies),
          Origin: origin,
        },
        body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
      }),
    );

    const continueCookies = continueResponse.headers.getSetCookie();

    if (!continueResponse.ok) {
      const payload = (await continueResponse.json().catch(() => ({}))) as {
        message?: string;
      };
      return htmlResponse(
        renderPage(
          "Could not continue",
          `<p class="error" role="alert">${escapeHtml(
            payload?.message ?? "The authorization could not be resumed.",
          )}</p>
          <p><a href="/select-company?${escapeHtml(oauthQuery)}">Go back</a></p>`,
        ),
        continueResponse.status >= 400 && continueResponse.status < 500
          ? continueResponse.status
          : 500,
        [...activeCookies, ...continueCookies],
      );
    }

    const result = (await continueResponse.json()) as {
      redirect?: boolean;
      url?: string;
    };
    if (!result.url) {
      return htmlResponse(
        renderPage(
          "No next step",
          `<p class="error" role="alert">The authorization resumed but returned no next step.</p>
          <p><a href="/login">Go to sign in</a></p>`,
        ),
        500,
        [...activeCookies, ...continueCookies],
      );
    }

    // Send the browser back to the client with every refreshed cookie.
    const redirectHeaders = new Headers({ Location: result.url });
    for (const cookie of [...activeCookies, ...continueCookies]) {
      redirectHeaders.append("Set-Cookie", cookie);
    }
    return new Response(null, { status: 302, headers: redirectHeaders });
  } catch (error) {
    logError("picker: POST failed", error);
    return htmlResponse(
      renderPage(
        "Something went wrong",
        `<p class="error" role="alert">Could not choose that company right now. Try again in a moment.</p>`,
      ),
      500,
    );
  }
}
