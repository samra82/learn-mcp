/**
 * The invitation acceptance page (`GET` and `POST /accept-invitation`).
 *
 * The server sends no email, so an admin copies this page's link to the invited
 * person. The invited person signs in to this server in a browser with the
 * invited email address, then presses Accept. The page checks, on the server:
 *
 * - the visitor is signed in to this server (otherwise it shows only a sign-in
 *   form, no invitation details);
 * - the invitation exists, is still pending and has not expired;
 * - the signed-in account's email matches the invitation's email (compared
 *   case-insensitively), so a different signed-in user cannot accept it;
 * - the account's email is marked verified;
 * - the person is not already a member and the company has room for another;
 * - the invitation is still pending when accepting (claimed atomically), and
 *   the new membership row is written through Better Auth's adapter, rolling
 *   the invitation back to pending if that write fails.
 *
 * Signing in on this page posts the form to this same route, which forwards it
 * to Better Auth's sign-in endpoint and passes its session cookies back to the
 * browser, then redirects to the GET page. That keeps the invitation URL (and
 * its id) intact through sign-in without putting it in the OAuth client flow.
 */

import type { Auth, OrganizationAdapter } from "./auth";
import { organizationAdapter } from "./auth";
import { escapeHtml } from "./html";

type Viewer = {
  userId: string;
  email: string;
  emailVerified: boolean;
};

type InvitationCheckOk = {
  ok: true;
  invitation: {
    id: string;
    organizationId: string;
    email: string;
    role: string;
    expiresAt: Date | string;
  };
  organizationName: string;
  role: "admin" | "member";
  alreadyMember: boolean;
};

type InvitationCheckError = {
  ok: false;
  status: number;
  title: string;
  message: string;
};

type InvitationCheck = InvitationCheckOk | InvitationCheckError;

const MAX_MEMBERS = 100;

function logError(message: string, error?: unknown) {
  const name = error instanceof Error ? error.name : undefined;
  console.error(name ? `${message} (${name})` : message);
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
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
    body { font-family: system-ui, sans-serif; max-width: 440px; margin: 60px auto; padding: 24px; line-height: 1.5; }
    .form-group { margin-bottom: 16px; }
    label { display: block; margin-bottom: 6px; font-weight: 500; }
    input[type="email"], input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 16px; }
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

export function renderInvitationSignInPage(params: {
  invitationId: string;
  email?: string;
  error?: string;
}): string {
  const { invitationId, email = "", error } = params;
  const action = `/accept-invitation?id=${encodeURIComponent(invitationId)}`;

  return renderPage(
    "Sign in to accept your invitation",
    `${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
  <p>Sign in with the account whose email address was invited, then accept the invitation.</p>
  <form method="POST" action="${escapeHtml(action)}">
    <input type="hidden" name="intent" value="signin">
    <input type="hidden" name="invitationId" value="${escapeHtml(invitationId)}">
    <div class="form-group">
      <label for="email">Email</label>
      <input type="email" id="email" name="email" required autocomplete="email" value="${escapeHtml(email)}">
    </div>
    <div class="form-group">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" required autocomplete="current-password">
    </div>
    <button type="submit">Sign in</button>
  </form>
  <p class="hint">This server sends no email. Use the account whose address the company admin invited.</p>`,
  );
}

export function renderInvitationAcceptPage(params: {
  invitationId: string;
  organizationName: string;
  role: "admin" | "member";
  invitedEmail: string;
  userEmail: string;
  error?: string;
}): string {
  const { invitationId, organizationName, role, invitedEmail, userEmail, error } = params;
  const action = `/accept-invitation?id=${encodeURIComponent(invitationId)}`;

  return renderPage(
    "Accept your invitation",
    `${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
  <p>You are signed in as <strong>${escapeHtml(userEmail)}</strong>.</p>
  <p><strong>${escapeHtml(organizationName)}</strong> has invited you to join as <strong>${escapeHtml(role)}</strong>.</p>
  <p class="hint">This invitation is for ${escapeHtml(invitedEmail)}. The server sends no email, so a company admin shared this link with you.</p>
  <form method="POST" action="${escapeHtml(action)}">
    <input type="hidden" name="intent" value="accept">
    <input type="hidden" name="invitationId" value="${escapeHtml(invitationId)}">
    <button type="submit">Accept invitation</button>
  </form>`,
  );
}

export function renderInvitationMessagePage(title: string, message: string): string {
  return renderPage(title, `<p>${escapeHtml(message)}</p>`);
}

/**
 * Checks whether `viewer` may accept invitation `id`. Returns either the
 * details needed to render the accept form or a refusal a browser can read.
 */
async function checkInvitation(
  adapter: OrganizationAdapter,
  id: string,
  viewer: Viewer,
): Promise<InvitationCheck> {
  const invitation = await adapter.findInvitationById(id);
  if (!invitation) {
    return {
      ok: false,
      status: 404,
      title: "Invitation not found",
      message:
        "This invitation link is not valid. Ask a company admin to send you a new one.",
    };
  }

  // A different signed-in person must not learn who the invitation is for or
  // which company sent it, so check the recipient before returning any details.
  if (invitation.email.trim().toLowerCase() !== viewer.email.trim().toLowerCase()) {
    return {
      ok: false,
      status: 403,
      title: "Wrong account",
      message:
        "This invitation is for a different email address. Sign in as the invited person and open this link again.",
    };
  }

  if (invitation.status !== "pending") {
    return {
      ok: false,
      status: 410,
      title: "Invitation no longer pending",
      message:
        "This invitation has already been accepted, canceled or rejected. If you still need access, ask a company admin for a new invitation.",
    };
  }

  const expiresAt = new Date(invitation.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return {
      ok: false,
      status: 410,
      title: "Invitation expired",
      message:
        "This invitation has expired. Ask a company admin for a new invitation.",
    };
  }

  if (!viewer.emailVerified) {
    return {
      ok: false,
      status: 403,
      title: "Email not verified",
      message:
        "Verify your email address before accepting this invitation. This server sends no email, so ask the person who runs it to verify your account, then open this link again.",
    };
  }

  const role =
    invitation.role === "admin"
      ? ("admin" as const)
      : invitation.role === "member"
        ? ("member" as const)
        : null;
  if (!role) {
    return {
      ok: false,
      status: 400,
      title: "Invitation cannot be accepted",
      message:
        "This invitation names a role this server does not use. Ask a company admin for a new invitation.",
    };
  }

  const organization = await adapter.findOrganizationById(invitation.organizationId);
  if (!organization) {
    return {
      ok: false,
      status: 404,
      title: "Company not found",
      message:
        "The company for this invitation no longer exists, so it cannot be accepted.",
    };
  }

  const existingMember = await adapter.findMemberByOrgId({
    userId: viewer.userId,
    organizationId: invitation.organizationId,
  });

  return {
    ok: true,
    invitation: {
      id: invitation.id,
      organizationId: invitation.organizationId,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
    },
    organizationName: organization.name,
    role,
    alreadyMember: Boolean(existingMember),
  };
}

function viewerFromSession(session: {
  user: { id: string; email: string; emailVerified?: boolean | null };
}): Viewer {
  return {
    userId: session.user.id,
    email: session.user.email,
    emailVerified: Boolean(session.user.emailVerified),
  };
}

export async function handleAcceptInvitation(
  request: Request,
  options: { auth: Auth },
): Promise<Response> {
  const { auth } = options;
  const url = new URL(request.url);

  if (request.method === "GET") {
    const id = url.searchParams.get("id") ?? "";
    if (!id) {
      return htmlResponse(
        renderInvitationMessagePage(
          "Invitation link incomplete",
          "This link has no invitation id. Open the full link the company admin sent you.",
        ),
        400,
      );
    }

    try {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) {
        return htmlResponse(renderInvitationSignInPage({ invitationId: id }));
      }

      const adapter = await organizationAdapter(auth);
      const check = await checkInvitation(adapter, id, viewerFromSession(session));
      if (!check.ok) {
        return htmlResponse(
          renderInvitationMessagePage(check.title, check.message),
          check.status,
        );
      }
      if (check.alreadyMember) {
        return htmlResponse(
          renderInvitationMessagePage(
            "Already a member",
            `You are already a member of ${check.organizationName}. You do not need to accept this invitation.`,
          ),
        );
      }

      return htmlResponse(
        renderInvitationAcceptPage({
          invitationId: id,
          organizationName: check.organizationName,
          role: check.role,
          invitedEmail: check.invitation.email,
          userEmail: session.user.email,
        }),
      );
    } catch (error) {
      logError("invitation: could not check the invitation", error);
      return htmlResponse(
        renderInvitationMessagePage(
          "Something went wrong",
          "Could not check this invitation right now. Try again in a moment.",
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
    logError("invitation: could not read the form", error);
    return htmlResponse(
      renderInvitationMessagePage(
        "Bad request",
        "The form could not be read. Go back and try again.",
      ),
      400,
    );
  }

  const id =
    url.searchParams.get("id") ?? String(form.get("invitationId") ?? "").trim();
  if (!id) {
    return htmlResponse(
      renderInvitationMessagePage(
        "Invitation link incomplete",
        "This link has no invitation id. Open the full link the company admin sent you.",
      ),
      400,
    );
  }

  const intent = String(form.get("intent") ?? "");

  // Step 1: the sign-in form. Forward the credentials to Better Auth's own
  // sign-in endpoint (with this request's headers so its origin check sees the
  // same origin) and hand the browser its session cookies.
  if (intent !== "accept") {
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    if (!email || !password) {
      return htmlResponse(
        renderInvitationSignInPage({
          invitationId: id,
          email,
          error: "Enter your email and password to sign in.",
        }),
        400,
      );
    }

    try {
      const headers = new Headers(request.headers);
      headers.set("Content-Type", "application/json");
      headers.delete("Content-Length");

      const signInResponse = await auth.handler(
        new Request(new URL("/api/auth/sign-in/email", request.url), {
          method: "POST",
          headers,
          body: JSON.stringify({ email, password }),
        }),
      );

      if (!signInResponse.ok) {
        return htmlResponse(
          renderInvitationSignInPage({
            invitationId: id,
            email,
            error: "That email and password did not sign in. Check them and try again.",
          }),
          signInResponse.status === 429 ? 429 : 401,
        );
      }

      const redirectHeaders = new Headers({
        Location: `/accept-invitation?id=${encodeURIComponent(id)}`,
      });
      for (const cookie of signInResponse.headers.getSetCookie()) {
        redirectHeaders.append("Set-Cookie", cookie);
      }
      return new Response(null, { status: 303, headers: redirectHeaders });
    } catch (error) {
      logError("invitation: sign-in request failed", error);
      return htmlResponse(
        renderInvitationSignInPage({
          invitationId: id,
          email,
          error: "Could not sign in right now. Try again in a moment.",
        }),
        500,
      );
    }
  }

  // Step 2: accept. Re-check everything against the current session, because
  // the page shown earlier could be stale.
  try {
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      return htmlResponse(
        renderInvitationSignInPage({
          invitationId: id,
          error: "Sign in to accept this invitation.",
        }),
        401,
      );
    }

    const viewer = viewerFromSession(session);
    const adapter = await organizationAdapter(auth);
    const check = await checkInvitation(adapter, id, viewer);
    if (!check.ok) {
      return htmlResponse(
        renderInvitationMessagePage(check.title, check.message),
        check.status,
      );
    }
    if (check.alreadyMember) {
      return htmlResponse(
        renderInvitationMessagePage(
          "Already a member",
          `You are already a member of ${check.organizationName}. You do not need to accept this invitation.`,
        ),
      );
    }

    const memberCount = await adapter.countMembers({
      organizationId: check.invitation.organizationId,
    });
    if (memberCount >= MAX_MEMBERS) {
      return htmlResponse(
        renderInvitationMessagePage(
          "Company is full",
          `This company already has ${MAX_MEMBERS} members, its limit. Ask a company admin to make room before you accept.`,
        ),
        403,
      );
    }

    // Claim the invitation atomically: only a still-pending invitation moves
    // to accepted, so two browser tabs or requests cannot both add a member.
    const accepted = await adapter.updateInvitation({
      invitationId: id,
      status: "accepted",
      fromStatus: "pending",
    });
    if (!accepted) {
      return htmlResponse(
        renderInvitationMessagePage(
          "Invitation no longer pending",
          "This invitation was just accepted or is no longer pending. If you are not a member yet, ask a company admin for a new invitation.",
        ),
        410,
      );
    }

    try {
      await adapter.createMember({
        organizationId: check.invitation.organizationId,
        userId: viewer.userId,
        role: check.role,
        createdAt: new Date(),
      });
    } catch (error) {
      logError("invitation: could not add the member", error);
      try {
        await adapter.updateInvitation({
          invitationId: id,
          status: "pending",
          fromStatus: "accepted",
        });
      } catch (rollbackError) {
        logError("invitation: could not return the invitation to pending", rollbackError);
      }
      return htmlResponse(
        renderInvitationMessagePage(
          "Could not accept your invitation",
          "The invitation is still pending. Try again in a moment; if it keeps failing, ask a company admin to check the server.",
        ),
        500,
      );
    }

    // Best effort, matching Better Auth's own accept endpoint: make the company
    // the browser session's active company. Membership is already saved, so a
    // failure here does not undo the acceptance.
    try {
      await auth.api.setActiveOrganization({
        headers: request.headers,
        body: { organizationId: check.invitation.organizationId },
      });
    } catch (error) {
      logError("invitation: could not set the browser session's active company", error);
    }

    return htmlResponse(
      renderInvitationMessagePage(
        `You joined ${check.organizationName}`,
        `You are now a ${check.role} of ${check.organizationName}. Disconnect and reconnect the app you use with Stockroom (for example Claude or ChatGPT) to work in this company; an existing connection keeps the company it was connected to.`,
      ),
    );
  } catch (error) {
    logError("invitation: accept request failed", error);
    return htmlResponse(
      renderInvitationMessagePage(
        "Something went wrong",
        "Could not accept this invitation right now. Try again in a moment.",
      ),
      500,
    );
  }
}
