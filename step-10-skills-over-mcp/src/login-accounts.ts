/**
 * Remembers accounts that signed in successfully on this browser.
 *
 * The sign-in page is server-rendered, so the browser carries a small
 * HttpOnly cookie listing recent accounts (newest first): name, email and
 * optional profile image. It is only a convenience for the account chooser:
 * the cookie grants nothing, and the server still verifies the password or
 * identity provider on every sign-in.
 *
 * The list is kept short and every field is validated before it is shown
 * again, so a tampered cookie cannot inject markup or grow without bound.
 */

import type { Auth } from "./auth";

export const ACCOUNT_HINT_COOKIE = "stockroom_accounts";

export type SavedAccount = {
  email: string;
  name: string;
  image?: string;
};

const MAX_ACCOUNTS = 5;
const MAX_AGE_SECONDS = 60 * 60 * 24 * 180; // 180 days
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeAccountEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim();
  if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) return null;
  return email;
}

function fallbackName(email: string): string {
  return email.split("@")[0] || email;
}

function normalizeAccountName(value: unknown, email: string): string {
  if (typeof value !== "string") return fallbackName(email);
  const name = value.trim().replace(/\s+/g, " ");
  if (!name) return fallbackName(email);
  return name.slice(0, 100);
}

function normalizeAccountImage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const image = value.trim();
  if (!image || image.length > 500) return undefined;
  try {
    const url = new URL(image);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function normalizeAccount(value: unknown): SavedAccount | null {
  // Older cookies stored only an array of email strings. Keep reading them so
  // a deploy does not clear a browser's saved accounts.
  if (typeof value === "string") {
    const email = normalizeAccountEmail(value);
    if (!email) return null;
    return { email, name: fallbackName(email) };
  }
  if (!value || typeof value !== "object") return null;

  const record = value as Record<string, unknown>;
  const email = normalizeAccountEmail(record.email);
  if (!email) return null;
  const account: SavedAccount = {
    email,
    name: normalizeAccountName(record.name, email),
  };
  const image = normalizeAccountImage(record.image);
  if (image) account.image = image;
  return account;
}

function dedupeAccounts(values: unknown[]): SavedAccount[] {
  const seen = new Set<string>();
  const result: SavedAccount[] = [];
  for (const value of values) {
    const account = normalizeAccount(value);
    if (!account) continue;
    const key = account.email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(account);
    if (result.length >= MAX_ACCOUNTS) break;
  }
  return result;
}

/** Read recent accounts from the browser's Cookie header, newest first. */
export function parseAccountHints(cookieHeader: string | null): SavedAccount[] {
  if (!cookieHeader) return [];

  let raw: string | undefined;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq) === ACCOUNT_HINT_COOKIE) {
      raw = trimmed.slice(eq + 1);
      break;
    }
  }
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (!Array.isArray(parsed)) return [];
    return dedupeAccounts(parsed);
  } catch {
    // A malformed or tampered cookie is ignored rather than breaking login.
    return [];
  }
}

/** Put the just-used account first, keeping up to five recent accounts. */
export function rememberAccount(
  existing: SavedAccount[],
  account: SavedAccount,
): SavedAccount[] {
  const normalized = normalizeAccount(account);
  if (!normalized) return dedupeAccounts(existing);
  return dedupeAccounts([normalized, ...existing]);
}

export function buildAccountCookie(accounts: SavedAccount[], secure: boolean): string {
  const parts = [
    `${ACCOUNT_HINT_COOKIE}=${encodeURIComponent(JSON.stringify(dedupeAccounts(accounts)))}`,
    "Path=/",
    `Max-Age=${MAX_AGE_SECONDS}`,
    "SameSite=Lax",
    "HttpOnly",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

type BodyIdentity = {
  email: string | null;
  name: string | null;
};

async function identityFromAuthBody(request: Request): Promise<BodyIdentity> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  try {
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as { email?: unknown; name?: unknown };
      return {
        email: normalizeAccountEmail(body?.email),
        name: typeof body?.name === "string" ? body.name : null,
      };
    }
    if (
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data")
    ) {
      const form = await request.formData();
      const name = form.get("name");
      return {
        email: normalizeAccountEmail(form.get("email")),
        name: typeof name === "string" ? name : null,
      };
    }
  } catch {
    // An unreadable body is Better Auth's problem to report; just skip the hint.
  }
  return { email: null, name: null };
}

async function lookupUserProfile(
  db: D1Database,
  email: string,
): Promise<{ name?: string; image?: string }> {
  try {
    const row = await db
      .prepare(
        "SELECT name, image FROM user WHERE lower(email) = lower(?) LIMIT 1",
      )
      .bind(email)
      .first<{ name: string | null; image: string | null }>();
    return {
      name: row?.name ?? undefined,
      image: row?.image ?? undefined,
    };
  } catch {
    // The login itself already succeeded; a failed profile lookup only means
    // the card falls back to the name from the form/email.
    return {};
  }
}

/**
 * Forward an email sign-in or sign-up response and, on success, add the
 * account to the browser's saved-accounts cookie. Failed attempts leave the
 * cookie alone.
 *
 * The clone is made before Better Auth consumes the request body.
 */
export async function handleEmailAuthWithAccountHint(
  request: Request,
  auth: Auth,
  db: D1Database,
): Promise<Response> {
  const bodyCopy = request.clone();
  const response = await auth.handler(request);

  if (response.status < 200 || response.status >= 400) return response;

  const identity = await identityFromAuthBody(bodyCopy);
  if (!identity.email) return response;

  const profile = await lookupUserProfile(db, identity.email);
  const account: SavedAccount = {
    email: identity.email,
    name: normalizeAccountName(
      profile.name ?? identity.name,
      identity.email,
    ),
  };
  const image = normalizeAccountImage(profile.image);
  if (image) account.image = image;

  const accounts = rememberAccount(
    parseAccountHints(request.headers.get("cookie")),
    account,
  );
  const secure = new URL(request.url).protocol === "https:";

  // Copy headers explicitly so every Better Auth Set-Cookie header stays
  // separate, then append ours as one more.
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (name.toLowerCase() === "set-cookie") continue;
    headers.set(name, value);
  }
  for (const cookie of response.headers.getSetCookie()) {
    headers.append("Set-Cookie", cookie);
  }
  headers.append("Set-Cookie", buildAccountCookie(accounts, secure));

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
