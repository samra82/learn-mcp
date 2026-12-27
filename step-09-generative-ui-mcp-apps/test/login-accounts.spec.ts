import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getMigrations } from "better-auth/db/migration";
import { getAuth, type Auth, type AuthEnv } from "../src/auth";
import {
  ACCOUNT_HINT_COOKIE,
  buildAccountCookie,
  parseAccountHints,
  rememberAccount,
  type SavedAccount,
} from "../src/login-accounts";

const ORIGIN = "http://localhost:8787";
const PASSWORD = "correct-horse-battery";
const testEnv = env as unknown as AuthEnv;
const db = testEnv.AUTH_DB;
let auth: Auth;

describe("account hints", () => {
  it("parses valid, encoded account lists and ignores malformed values", () => {
    const cookie = `${ACCOUNT_HINT_COOKIE}=${encodeURIComponent(
      JSON.stringify([
        { email: "newest@example.test", name: "Newest Account" },
        { email: "older@example.test", name: "Older Account", image: "https://example.test/a.png" },
      ]),
    )}`;
    expect(parseAccountHints(cookie)).toEqual([
      { email: "newest@example.test", name: "Newest Account" },
      { email: "older@example.test", name: "Older Account", image: "https://example.test/a.png" },
    ]);
    expect(parseAccountHints(`${ACCOUNT_HINT_COOKIE}=not-json`)).toEqual([]);
    expect(parseAccountHints(`${ACCOUNT_HINT_COOKIE}=${encodeURIComponent("{}")}`)).toEqual([]);
    expect(
      parseAccountHints(
        `${ACCOUNT_HINT_COOKIE}=${encodeURIComponent(
          JSON.stringify([
            { email: "not-an-email", name: "Bad" },
            { email: "ok@example.test", name: "OK" },
          ]),
        )}`,
      ),
    ).toEqual([{ email: "ok@example.test", name: "OK" }]);
  });

  it("still reads an older cookie that stores only email strings", () => {
    const cookie = `${ACCOUNT_HINT_COOKIE}=${encodeURIComponent(
      JSON.stringify(["legacy@example.test"]),
    )}`;
    expect(parseAccountHints(cookie)).toEqual([
      { email: "legacy@example.test", name: "legacy" },
    ]);
  });

  it("moves a repeated email to the front and keeps at most five accounts", () => {
    const existing: SavedAccount[] = [
      { email: "one@example.test", name: "One" },
      { email: "two@example.test", name: "Two" },
      { email: "three@example.test", name: "Three" },
      { email: "four@example.test", name: "Four" },
      { email: "five@example.test", name: "Five" },
    ];
    const accounts = rememberAccount(existing, {
      email: "THREE@example.test",
      name: "Three Updated",
    });
    expect(accounts).toEqual([
      { email: "THREE@example.test", name: "Three Updated" },
      { email: "one@example.test", name: "One" },
      { email: "two@example.test", name: "Two" },
      { email: "four@example.test", name: "Four" },
      { email: "five@example.test", name: "Five" },
    ]);
    expect(
      rememberAccount(accounts, { email: "six@example.test", name: "Six" }),
    ).toHaveLength(5);
    expect(
      rememberAccount(accounts, { email: "not-an-email", name: "Bad" }),
    ).toEqual(accounts);
  });

  it("serializes the cookie as HttpOnly, SameSite=Lax and Secure only over HTTPS", () => {
    const insecure = buildAccountCookie(
      [{ email: "a@example.test", name: "A" }],
      false,
    );
    expect(insecure).toContain(`${ACCOUNT_HINT_COOKIE}=`);
    expect(insecure).toContain("HttpOnly");
    expect(insecure).toContain("SameSite=Lax");
    expect(insecure).not.toContain("Secure");

    expect(
      buildAccountCookie([{ email: "a@example.test", name: "A" }], true),
    ).toContain("Secure");
  });
});

beforeAll(async () => {
  auth = await getAuth(testEnv);
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
});

async function createAccount(email: string, name = "Login Hint Tester") {
  await auth.api.signUpEmail({
    body: { name, email, password: PASSWORD },
  });
}

function accountCookieFrom(response: Response): string | undefined {
  return response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${ACCOUNT_HINT_COOKIE}=`));
}

async function signIn(email: string, password: string, existingCookie?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: ORIGIN,
  };
  if (existingCookie) headers.Cookie = existingCookie;
  return exports.default.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ email, password }).toString(),
    redirect: "manual",
  });
}

describe("login account cookie through the Worker", () => {
  it("remembers a successful sign-in and shows its account card on the login page", async () => {
    const email = `hint-${crypto.randomUUID()}@example.test`;
    const name = "Samra Khan";
    await createAccount(email, name);

    const response = await signIn(email, PASSWORD);
    expect(response.status).toBe(200);
    const accountCookie = accountCookieFrom(response);
    expect(accountCookie).toBeDefined();

    const cookiePair = accountCookie!.split(";")[0];
    const page = await exports.default.fetch(`${ORIGIN}/login?client_id=client&sig=signed`, {
      method: "GET",
      headers: { Cookie: cookiePair },
      redirect: "manual",
    });
    const html = await page.text();

    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(html).toContain("Choose an account");
    expect(html).toContain(name);
    expect(html).toContain("SK");
    expect(html).toContain(`value="${email}"`);
    expect(html).toContain("Last used");
    expect(html).toContain("client_id=client&amp;sig=signed");
  });

  it("stores saved profile images from the user record", async () => {
    const email = `hint-image-${crypto.randomUUID()}@example.test`;
    const name = "Image Person";
    await createAccount(email, name);
    await db
      .prepare("UPDATE user SET image = ? WHERE email = ?")
      .bind("https://example.test/profile.png", email)
      .run();

    const response = await signIn(email, PASSWORD);
    const accountCookie = accountCookieFrom(response);
    expect(accountCookie).toBeDefined();
    expect(parseAccountHints(accountCookie!.split(";")[0])[0]).toEqual({
      email,
      name,
      image: "https://example.test/profile.png",
    });
  });

  it("does not change saved accounts after a failed sign-in", async () => {
    const email = `hint-fail-${crypto.randomUUID()}@example.test`;
    await createAccount(email);
    const existing = `${ACCOUNT_HINT_COOKIE}=${encodeURIComponent(
      JSON.stringify([{ email: "old@example.test", name: "Old Account" }]),
    )}`;

    const response = await signIn(email, "wrong-password", existing);
    expect(response.status).toBe(401);
    expect(accountCookieFrom(response)).toBeUndefined();
  });

  it("remembers the account after a successful sign-up", async () => {
    const email = `hint-signup-${crypto.randomUUID()}@example.test`;
    const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        name: "Signup Hint Tester",
        email,
        password: PASSWORD,
      }).toString(),
      redirect: "manual",
    });

    expect(response.status).toBeLessThan(400);
    const accountCookie = accountCookieFrom(response);
    expect(accountCookie).toBeDefined();
    expect(parseAccountHints(accountCookie!.split(";")[0])).toEqual([
      { email, name: "Signup Hint Tester" },
    ]);
  });
});
