import { describe, expect, it } from "vitest";
import { getAuth, trustedAuthOrigins } from "../src/auth";
import { env } from "cloudflare:workers";

describe("trusted authentication origins", () => {
  it("does not trust localhost origins for a production base URL", () => {
    expect(trustedAuthOrigins("https://mcp.example.com")).toEqual([
      "https://mcp.example.com",
    ]);
  });

  it("keeps the explicit localhost origins for local development", () => {
    expect(trustedAuthOrigins("http://localhost:8787")).toEqual([
      "http://localhost:8787",
      "http://127.0.0.1:8787",
    ]);
  });

  it("initializes Better Auth before reusing its instance", async () => {
    const first = await getAuth(env as Parameters<typeof getAuth>[0]);
    const second = await getAuth(env as Parameters<typeof getAuth>[0]);

    expect(second).toBe(first);
    await expect(first.$context).resolves.toBeDefined();
  });
});
