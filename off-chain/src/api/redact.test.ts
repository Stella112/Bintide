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
