import { describe, expect, it } from "vitest";
import { renderLoginPage } from "../src/login";

const accounts = [
  { email: "newest@example.test", name: "Newest Account" },
  { email: "older@example.test", name: "Older Account", image: "https://example.test/avatar.png" },
];

describe("renderLoginPage", () => {
  it("preserves the signed OAuth query when switching between sign-in and sign-up", () => {
    const oauthQuery =
      "response_type=code&client_id=https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json&sig=signed-value";

    const html = renderLoginPage({ oauthQuery, mode: "signin" });

    expect(html).toContain(
      'href="/login?response_type=code&amp;client_id=https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json&amp;sig=signed-value&amp;mode=signup"',
    );
    expect(html).not.toContain('href="/login?/login?');
    expect(html).toContain(
      'name="oauth_query" value="response_type=code&amp;client_id=https%3A%2F%2Fchatgpt.com%2Foauth%2Fclient.json&amp;sig=signed-value"',
    );
  });

  it("prefills the last email and marks the newest saved account as last used", () => {
    const oauthQuery = "client_id=client&sig=signed-value";
    const html = renderLoginPage({
      oauthQuery,
      mode: "signin",
      accounts,
    });

    expect(html).toContain(
      'name="email" required autocomplete="username" value="newest@example.test"',
    );
    expect(html).toContain("Last used");
    expect(html).toContain("Newest Account");
    expect(html).toContain("Older Account");
    expect(html).toContain("older@example.test");
    expect(html).toContain("account=1");
    expect(html).toContain("client_id=client&amp;sig=signed-value&amp;mode=signin&amp;account=1");
  });

  it("shows initials for accounts without an image and renders a saved profile image when present", () => {
    const html = renderLoginPage({
      oauthQuery: "client_id=client&sig=signed-value",
      mode: "signin",
      accounts,
    });

    expect(html).toContain('<span class="avatar-initials">NA</span>');
    expect(html).toContain(
      '<img class="avatar-image" src="https://example.test/avatar.png" alt="">',
    );
  });

  it("shows a selected saved account in the email box", () => {
    const html = renderLoginPage({
      oauthQuery: "client_id=client&sig=signed-value",
      mode: "signin",
      accounts,
      prefillEmail: "older@example.test",
    });

    expect(html).toContain('value="older@example.test"');
  });

  it("does not show saved accounts on sign-up", () => {
    const html = renderLoginPage({
      oauthQuery: "client_id=client&sig=signed-value",
      mode: "signup",
      accounts,
    });

    expect(html).not.toContain("Choose an account");
    expect(html).toContain('name="email" required autocomplete="username" value=""');
  });
});
