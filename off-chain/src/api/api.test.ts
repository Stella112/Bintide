// The API's contract: the committed OpenAPI file is exactly what the routes
// generate, and every route answers bad input with a 4xx, not a crash.
import { readFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

import { BinTide } from "../bintide/sdk.js";
import { openapi } from "./openapi.js";
import { match, routes } from "./routes.js";
import { createApiServer } from "./server.js";

describe("HTTP API", () => {
  it("openapi.json is generated from the routes (run `just openapi` after changing them)", () => {
    expect(JSON.parse(readFileSync("openapi.json", "utf8"))).toEqual(openapi());
  });

  it("serves every endpoint the build prompt names", () => {
    const names = routes.map((r) => `${r.method} ${r.path}`);
    for (const n of ["GET /pools", "GET /quote", "POST /build/swap", "POST /build/deposit", "POST /build/limit", "GET /price/{pair}", "GET /depth/{pair}", "GET /cover/quote", "GET /positions/{owner}", "POST /build/cover", "POST /submit", "POST /build/settle", "GET /simulate"]) {
      expect(names).toContain(n);
    }
  });

  it("matches path parameters", () => {
    expect(match("GET", "/price/lovelace-abc")?.params).toEqual({ pair: "lovelace-abc" });
    expect(match("GET", "/nowhere")).toBeNull();
  });

  it("answers bad requests with 4xx and the reason", async () => {
    // No provider is reached: each request fails validation first.
    const sdk = new BinTide({ provider: {} as never, network: "preprod", pools: [] });
    const server = createApiServer(sdk).listen(0);
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const q = await fetch(`${base}/quote?pair=lovelace-x&side=up&amount=1`);
      expect(q.status).toBe(400);
      expect((await q.json()).error).toMatch(/side/);
      const b = await fetch(`${base}/build/swap`, { method: "POST", body: "not json" });
      expect(b.status).toBe(400);
      const c = await fetch(`${base}/cover/quote?positionId=x&termMs=1&cap=1`);
      expect(c.status).toBe(400);
      expect((await c.json()).error).toMatch(/position id/);
      expect((await fetch(`${base}/nope`)).status).toBe(404);
      expect((await fetch(`${base}/openapi.json`)).status).toBe(200);
      // The frontend's fixed files, and nothing else from disk.
      const page = await fetch(`${base}/`);
      expect(page.headers.get("content-type")).toMatch(/text\/html/);
      expect(await page.text()).toContain("TESTNET FIXTURE");
      expect((await fetch(`${base}/app.js`)).headers.get("content-type")).toMatch(/javascript/);
      expect((await fetch(`${base}/../package.json`)).status).toBe(404);
      expect((await fetch(`${base}/web/index.html`)).status).toBe(404);
    } finally {
      server.close();
    }
  });
});
