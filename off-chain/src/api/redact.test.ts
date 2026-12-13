import { describe, expect, it } from "vitest";

import { redact } from "./server.js";

describe("redact", () => {
  it("hides the key inside a Demeter address", () => {
    const out = redact("GET https://abc123def456.cardano-preprod.blockfrost-m1.demeter.run/api/v0/x failed", []);
    expect(out).not.toContain("abc123def456");
    expect(out).toContain("***.cardano-preprod.blockfrost-m1.demeter.run");
  });

  it("hides a named secret wherever it appears", () => {
    expect(redact('{"error":"token sekret-value-1 refused"}', ["sekret-value-1"])).toBe('{"error":"token *** refused"}');
  });

  it("leaves other text alone, and ignores blank secrets", () => {
    expect(redact("no route GET /x", [undefined, ""])).toBe("no route GET /x");
  });
});

import { rateLimiter } from "./server.js";

describe("rateLimiter", () => {
  it("allows up to the limit per minute, then refuses until the minute ends", () => {
    const allow = rateLimiter(2);
    expect([allow("a", 0), allow("a", 1), allow("a", 2)]).toEqual([true, true, false]);
    expect(allow("b", 2)).toBe(true);
    expect(allow("a", 60_000)).toBe(true);
  });
  it("is off when the limit is 0", () => {
    const allow = rateLimiter(0);
    expect(Array.from({ length: 50 }, () => allow("a", 0)).every(Boolean)).toBe(true);
  });
});
