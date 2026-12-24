import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth, type Auth, type AuthEnv } from "../src/auth";

// These tests exercise the two signed-in browser pages added in prompt 6 of
// step 7: the per-company SSO admin page (`/company-sso`, `/sso-signin`) and
// the company picker (`/select-company`). They run against the real auth D1
// database, and every company id is deterministic so re-runs are repeatable.

const ORIGIN = "http://localhost:8787";

const testEnv = env as unknown as AuthEnv;
const db = testEnv.AUTH_DB;

const NOW = Date.now();

const ORG_ALPHA = "org_sso_alpha";
const ORG_BETA = "org_sso_beta";
const ORG_GAMMA = "org_sso_gamma";

const EMAIL_ALPHA_ADMIN = "alpha-admin@alpha.test";
const EMAIL_ALPHA_MEMBER = "alpha-member@alpha.test";
const EMAIL_BETA_ADMIN = "beta-admin@beta.test";
const EMAIL_MULTI = "multi@alpha.test";
const EMAIL_GAMMA_HIRE = "newhire@gamma.test";

const PASSWORD = "correct-horse-battery";

// A value we seed into the provider row and then assert never appears in HTML.
const SEEDED_SECRET = "seeded-client-secret-value";

let auth: Auth;

async function insertOrganization(orgId: string, name: string) {
  await db
    .prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, ?, ?, ?)`,
    )
    .bind(orgId, name, `slug-${orgId.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`, NOW)
    .run();
}

async function addMember(orgId: string, userId: string, role: "admin" | "member") {
  await db
    .prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(`member-${orgId}-${userId}`, orgId, userId, role, NOW)
    .run();
}

async function insertProvider(params: {
  providerId: string;
  issuer: string;
  domain: string;
  organizationId: string;
  userId: string;
  clientSecret?: string;
}) {
  await db
    .prepare(
      `INSERT INTO ssoProvider
         (id, issuer, oidcConfig, samlConfig, userId, providerId, organizationId, domain)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .bind(
      `sso-${params.providerId}`,
      params.issuer,
      JSON.stringify({
        issuer: params.issuer,
        clientId: "seeded-client-id",
        clientSecret: params.clientSecret ?? SEEDED_SECRET,
      }),
      params.userId,
      params.providerId,
      params.organizationId,
      params.domain,
    )
    .run();
}

/** Creates a real account so it can sign in with email and password. */
async function createAccount(email: string, name: string): Promise<string> {
  const result = await auth.api.signUpEmail({ body: { name, email, password: PASSWORD } });
  const userId = result.user.id;
  await db.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(userId).run();
  return userId;
}

/** Signs in through the Worker's own auth route, like a browser would. */
async function signInCookie(email: string): Promise<string> {
  const response = await exports.default.fetch("http://localhost/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD }),
    redirect: "manual",
  });
  expect(response.status, `sign-in for ${email}`).toBe(200);
  return cookieFrom(response);
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

async function getPage(path: string, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  return exports.default.fetch(`http://localhost${path}`, {
    method: "GET",
    headers,
    redirect: "manual",
  });
}

async function postForm(
  path: string,
  fields: Record<string, string>,
  cookie?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: ORIGIN,
  };
  if (cookie) headers.Cookie = cookie;
  return exports.default.fetch(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: new URLSearchParams(fields).toString(),
    redirect: "manual",
  });
}

/** The company ids a user is a member of, read straight from D1. */
async function memberOrgIds(userId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY organizationId")
    .bind(userId)
    .all<{ organizationId: string }>();
  return (results ?? []).map((row) => row.organizationId);
}

async function activeOrganizationId(cookie: string): Promise<string | null> {
  // The session cookie is `<token>.<signature>`; look up exactly that session
  // so a second sign-in in an earlier test cannot be read by mistake.
  const pair = cookie
    .split("; ")
    .find((part) => part.startsWith("better-auth.session_token="));
  const value = decodeURIComponent(
    pair ? pair.slice(pair.indexOf("=") + 1) : "",
  );
  const token = value.split(".")[0] ?? "";
  const row = await db
    .prepare("SELECT activeOrganizationId FROM session WHERE token = ?")
    .bind(token)
    .first<{ activeOrganizationId: string | null }>();
  return row?.activeOrganizationId ?? null;
}

let userIdAlphaAdmin = "";
let userIdAlphaMember = "";
let userIdBetaAdmin = "";
let userIdMulti = "";

beforeAll(async () => {
  auth = await getAuth(testEnv);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();

  await insertOrganization(ORG_ALPHA, "Alpha Supplies");
  await insertOrganization(ORG_BETA, "Beta Trading");
  await insertOrganization(ORG_GAMMA, "Gamma Wholesale");

  userIdAlphaAdmin = await createAccount(EMAIL_ALPHA_ADMIN, "Alpha Admin");
  userIdAlphaMember = await createAccount(EMAIL_ALPHA_MEMBER, "Alpha Member");
  userIdBetaAdmin = await createAccount(EMAIL_BETA_ADMIN, "Beta Admin");
  userIdMulti = await createAccount(EMAIL_MULTI, "Multi Company");

  await addMember(ORG_ALPHA, userIdAlphaAdmin, "admin");
  await addMember(ORG_ALPHA, userIdAlphaMember, "member");
  await addMember(ORG_BETA, userIdBetaAdmin, "admin");
  await addMember(ORG_ALPHA, userIdMulti, "member");
  await addMember(ORG_BETA, userIdMulti, "admin");

  // One linked provider per company, so the pages can be checked for leaks.
  await insertProvider({
    providerId: "alpha-oidc",
    issuer: "https://idp.alpha.test",
    domain: "alpha.test",
    organizationId: ORG_ALPHA,
    userId: userIdAlphaAdmin,
  });
  await insertProvider({
    providerId: "beta-oidc",
    issuer: "https://idp.beta.test",
    domain: "beta.test",
    organizationId: ORG_BETA,
    userId: userIdBetaAdmin,
    clientSecret: "beta-secret-value",
  });
});

// ---------------------------------------------------------------------------
// /company-sso: the admin page that links one company's identity provider
// ---------------------------------------------------------------------------

describe("GET /company-sso", () => {
  it("asks a signed-out visitor to sign in first", async () => {
    const response = await getPage("/company-sso");
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Sign in to link single sign-on");
    expect(html).not.toContain('name="providerId"');
  });

  it("shows an admin only their own company and its linked provider", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_ADMIN);
    const response = await getPage("/company-sso", cookie);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Alpha Supplies");
    expect(html).toContain("alpha-oidc");
    expect(html).toContain("alpha.test");

    // Another company's provider must never appear on this page.
    expect(html).not.toContain("beta-oidc");
    expect(html).not.toContain("Beta Trading");
    expect(html).not.toContain("beta.test");

    // The stored client secret is never rendered back.
    expect(html).not.toContain(SEEDED_SECRET);
    expect(html).not.toContain("beta-secret-value");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not offer a member's company they only belong to as a member", async () => {
    // Signing up gave this user a personal company of their own (where they
    // are admin), so the page still shows that one form. Alpha Supplies,
    // where they are only a member, is not offered.
    const cookie = await signInCookie(EMAIL_ALPHA_MEMBER);
    const response = await getPage("/company-sso", cookie);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Alpha Member&#39;s company");
    expect(html).not.toContain(`value="${ORG_ALPHA}"`);
    expect(html).not.toContain("alpha-oidc");
    expect(html).not.toContain("Alpha Supplies");
  });
});

describe("POST /company-sso", () => {
  const validFields = {
    providerId: "alpha-new-oidc",
    issuer: "https://idp.alpha-new.test",
    domain: "alpha-new.test",
    clientId: "alpha-new-client",
    clientSecret: "typed-in-the-browser-only",
    organizationId: ORG_ALPHA,
  };

  it("refuses a member who tries to link a provider", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_MEMBER);
    const response = await postForm("/company-sso", validFields, cookie);
    const html = await response.text();

    expect(response.status).toBe(403);
    expect(html).toContain("Only an admin");
  });

  it("refuses an admin of another company (tampered company field)", async () => {
    const cookie = await signInCookie(EMAIL_BETA_ADMIN);
    const response = await postForm("/company-sso", validFields, cookie);
    const html = await response.text();

    expect(response.status).toBe(403);
    expect(html).toContain("not a member of company");
  });

  it("refuses a provider id that is already taken", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_ADMIN);
    const response = await postForm(
      "/company-sso",
      { ...validFields, providerId: "beta-oidc", organizationId: ORG_ALPHA },
      cookie,
    );
    const html = await response.text();

    // The duplicate check runs before any network discovery, so this is a
    // local, fast refusal.
    expect(response.status).toBe(422);
    expect(html).toContain("already in use or reserved");
    expect(html).not.toContain("typed-in-the-browser-only");
  });

  it("requires the OIDC client id", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_ADMIN);
    const response = await postForm(
      "/company-sso",
      { ...validFields, clientId: "" },
      cookie,
    );
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain("client ID and company are all required");
  });

  it("explains how to allowlist an issuer the server does not trust", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_ADMIN);
    const response = await postForm("/company-sso", validFields, cookie);
    const html = await response.text();

    // The issuer is not in SSO_TRUSTED_ORIGINS, so discovery is refused
    // before any outbound request is made.
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(html).toContain("SSO_TRUSTED_ORIGINS");
    expect(html).not.toContain("typed-in-the-browser-only");
  });
});

// ---------------------------------------------------------------------------
// /sso-signin: the sign-in entry for staff whose company uses its own IdP
// ---------------------------------------------------------------------------

describe("POST /sso-signin", () => {
  it("refuses to start without the signed authorization request", async () => {
    const response = await postForm("/sso-signin", { email: EMAIL_ALPHA_ADMIN });
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain("needs the signed authorization request");
  });

  it("reports when no company has linked the email's domain", async () => {
    const response = await postForm("/sso-signin", {
      email: "someone@unlinked.test",
      oauth_query: "client_id=x&sig=y",
    });
    const html = await response.text();

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(html).toContain("Could not start single sign-on");
  });

  it("offers single sign-on on the sign-in page", async () => {
    const response = await getPage("/login?client_id=x&sig=y");
    const html = await response.text();

    expect(html).toContain('action="/sso-signin"');
    expect(html).toContain("Continue with single sign-on");
  });
});

// ---------------------------------------------------------------------------
// /select-company: the company picker
// ---------------------------------------------------------------------------

describe("GET /select-company", () => {
  it("asks for the signed authorization request", async () => {
    const response = await getPage("/select-company");
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("needs the signed authorization request");
  });

  it("sends a signed-out visitor to sign in with the request intact", async () => {
    const response = await getPage("/select-company?client_id=abc&sig=def");

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      "http://localhost/login?client_id=abc&sig=def",
    );
  });

  it("lists only the signed-in user's companies", async () => {
    const cookie = await signInCookie(EMAIL_MULTI);
    const response = await getPage("/select-company?client_id=abc&sig=def", cookie);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Choose your company");
    expect(html).toContain("Alpha Supplies");
    expect(html).toContain("Beta Trading");
    expect(html).not.toContain("Gamma Wholesale");
    expect(html).toContain('name="oauth_query" value="client_id=abc&amp;sig=def"');
    expect(html).toContain(`value="${ORG_ALPHA}"`);
    expect(html).toContain(`value="${ORG_BETA}"`);
  });

  it("shows a single-company user just that company", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_MEMBER);
    const response = await getPage("/select-company?client_id=abc&sig=def", cookie);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain("Alpha Supplies");
    expect(html).not.toContain("Beta Trading");
  });
});

describe("POST /select-company", () => {
  it("refuses a choice without a session", async () => {
    const response = await postForm("/select-company", {
      organizationId: ORG_ALPHA,
      oauth_query: "client_id=abc&sig=def",
    });

    expect(response.status).toBe(401);
    expect(await response.text()).toContain("Sign in to choose");
  });

  it("refuses a company the user does not belong to", async () => {
    const cookie = await signInCookie(EMAIL_ALPHA_MEMBER);
    const response = await postForm(
      "/select-company",
      { organizationId: ORG_BETA, oauth_query: "client_id=abc&sig=def" },
      cookie,
    );

    expect(response.status).toBe(403);
    expect(await response.text()).toContain("not a member of company");
  });

  it("remembers the chosen company and surfaces a bad signature", async () => {
    const cookie = await signInCookie(EMAIL_MULTI);
    const response = await postForm(
      "/select-company",
      { organizationId: ORG_BETA, oauth_query: "client_id=abc&sig=def" },
      cookie,
    );
    const html = await response.text();

    // The choice is stored on the session before the authorization resumes,
    // so the token's org_id can follow it. The hand-made signature is refused
    // by the continue endpoint, which the page reports.
    expect(response.status).toBe(400);
    expect(html).toContain("Could not continue");
    expect(await activeOrganizationId(cookie)).toBe(ORG_BETA);
  });
});

// ---------------------------------------------------------------------------
// Provisioning: SSO staff join their company, not a personal one
// ---------------------------------------------------------------------------

describe("SSO provisioning", () => {
  it("does not give a personal company to staff who sign in through SSO", async () => {
    await insertProvider({
      providerId: "gamma-oidc",
      issuer: "https://idp.gamma.test",
      domain: "gamma.test",
      organizationId: ORG_GAMMA,
      userId: userIdAlphaAdmin,
    });

    const userId = await createAccount(EMAIL_GAMMA_HIRE, "Gamma Hire");

    // The user-create hook skipped the personal company: the linked provider
    // is what will add them to Gamma Wholesale, as a member.
    expect(await memberOrgIds(userId)).toEqual([]);
  });
});
