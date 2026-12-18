import { describe, expect, it } from "vitest";
import { renderLoginPage } from "../src/login";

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
});
