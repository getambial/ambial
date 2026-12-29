import { describe, expect, it } from "vitest";

import { allowedOrigins, localPreviewOrigins } from "./auth-origins";

describe("local preview authentication", () => {
  it.each([
    ["http://127.0.0.1:3275", "http://localhost:3275"],
    ["http://localhost:3000", "http://127.0.0.1:3000"],
  ])("accepts the other loopback address on the same port for %s", (url, alias) => {
    expect(localPreviewOrigins(url, "development")).toEqual([alias]);
  });

  it("only adds an origin to a local development preview", () => {
    expect(localPreviewOrigins("http://127.0.0.1:3275", "production")).toEqual([]);
    expect(localPreviewOrigins("https://ambial.example", "development")).toEqual([]);
  });

  it("parses comma-separated AMBIAL_TRUSTED_ORIGINS and ignores malformed entries", () => {
    expect(
      allowedOrigins(
        "https://books.example.com",
        "production",
        "https://tailscale.local:3000/path, not-a-url, https://books.example.com/",
      ),
    ).toEqual(["https://tailscale.local:3000", "https://books.example.com"]);
  });
});
