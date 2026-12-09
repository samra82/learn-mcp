import { describe, expect, it, vi } from "vitest";
import {
  fetchClientMetadataResource,
  isSpecialUseHostname,
} from "../src/oauth-network";

describe("CIMD metadata transport", () => {
  it.each([301, 302, 303, 307, 308])("refuses redirect status %i", async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, { status, headers: { Location: "https://example.net/metadata" } }),
    );

    await expect(
      fetchClientMetadataResource("https://chatgpt.com/metadata", undefined, fetchImpl),
    ).rejects.toThrow(`redirect refused (${status})`);

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("allows 304 Not Modified for cache revalidation", async () => {
    const response = new Response(null, { status: 304 });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);

    await expect(
      fetchClientMetadataResource("https://chatgpt.com/metadata", undefined, fetchImpl),
    ).resolves.toBe(response);
  });

  it("allows metadata fetches only from trusted client hosts", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));

    await expect(
      fetchClientMetadataResource("https://chatgpt.com/oauth/client.json", undefined, fetchImpl),
    ).resolves.toBeInstanceOf(Response);
    await expect(
      fetchClientMetadataResource("https://claude.ai/oauth/client.json", undefined, fetchImpl),
    ).resolves.toBeInstanceOf(Response);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    for (const host of [
      "untrusted.example",
      "sub.chatgpt.com",
      "chatgpt.com.attacker.example",
      "evilchatgpt.com",
      "sub.claude.ai",
      "claude.ai.attacker.example",
    ]) {
      await expect(
        fetchClientMetadataResource(`https://${host}/metadata`, undefined, fetchImpl),
      ).rejects.toThrow("hostname is not on the trusted client allowlist");
    }

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    "localhost",
    "auth.localhost",
    "localhost.",
    "127.0.0.1",
    "2130706433",
    "10.0.0.8",
    "100.64.0.1",
    "172.20.10.2",
    "192.168.1.1",
    "192.0.2.15",
    "198.18.0.1",
    "203.0.113.8",
    "[::1]",
    "[fd00::1]",
    "[fe80::1]",
  ])("rejects special-use host %s before fetching", async (host) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const url = `https://${host}/metadata`;

    await expect(
      fetchClientMetadataResource(url, undefined, fetchImpl),
    ).rejects.toThrow("special-use hostnames are not allowed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("requires HTTPS", async () => {
    const fetchImpl = vi.fn<typeof fetch>();

    await expect(
      fetchClientMetadataResource("http://example.com/metadata", undefined, fetchImpl),
    ).rejects.toThrow("only HTTPS URLs are allowed");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not classify a public metadata hostname as special-use", () => {
    expect(isSpecialUseHostname("chatgpt.com")).toBe(false);
  });
});
